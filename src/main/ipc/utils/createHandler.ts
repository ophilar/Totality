/**
 * IPC Handler Wrapper Utility
 *
 * Provides a consistent pattern for creating IPC handlers with:
 * - Error handling and logging
 * - Type safety
 * - Reduced boilerplate
 */

import { ipcMain, IpcMainInvokeEvent, app } from 'electron'
import { getErrorMessage, isNodeError } from '../../services/utils/errorUtils'
import { getLoggingService } from '../../services/LoggingService'
import { z } from 'zod'
import { validateInput } from '../../validation/schemas'

/**
 * Options for creating an IPC handler
 */
export interface HandlerOptions {
  /** Whether to log the channel name on each call (for debugging) */
  logCalls?: boolean
  /** Custom error handler (default: logs error and rethrows) */
  onError?: (channel: string, error: unknown) => void
}

const authenticatedWebRpc = Symbol('authenticated-web-rpc')

export interface AuthenticatedWebRpcEvent {
  readonly [authenticatedWebRpc]: true
  sender: {
    id: number
    once: (event: 'destroyed', listener: () => void) => void
    removeListener: (event: 'destroyed', listener: () => void) => void
    send: (channel: string, ...args: unknown[]) => void
    isDestroyed: () => boolean
  }
}

export function createAuthenticatedWebRpcEvent(sender: AuthenticatedWebRpcEvent['sender']): AuthenticatedWebRpcEvent {
  return Object.defineProperty({ sender }, authenticatedWebRpc, { value: true }) as AuthenticatedWebRpcEvent
}

export function isAuthenticatedWebRpcEvent(event: object): event is AuthenticatedWebRpcEvent {
  return authenticatedWebRpc in event
}

type InvokeEvent = IpcMainInvokeEvent | AuthenticatedWebRpcEvent
export type RegisteredIpcHandler = (event: InvokeEvent, ...args: unknown[]) => unknown

const registeredHandlers = new Map<string, RegisteredIpcHandler>()

/** Both transports dispatch through the same registered validation boundary. */
export function getRegisteredIpcHandlers(): ReadonlyMap<string, RegisteredIpcHandler> {
  return registeredHandlers
}

function registerInvokeHandler(channel: string, handler: RegisteredIpcHandler): void {
  ipcMain.handle(channel, handler)
  registeredHandlers.set(channel, handler)
}

// Re-export error utilities for consumers
export { getErrorMessage, isNodeError }

/**
 * Validates that an incoming IPC message originates from an authorized local frame.
 * Enforces fail-closed security: missing events, missing sender frames, or missing URLs are rejected.
 */
export function validateSenderFrame(event: Pick<IpcMainInvokeEvent, 'senderFrame'> | AuthenticatedWebRpcEvent, channel: string): void {
  if (event && authenticatedWebRpc in event) return
  if (!event || !event.senderFrame) {
    getLoggingService().error('[IPC Security]', `Rejected unauthorized IPC request on ${channel}: missing event or senderFrame`)
    throw new Error(`Unauthorized IPC request on ${channel}: missing sender frame`)
  }

  const frameUrl = event.senderFrame.url
  if (!frameUrl) {
    getLoggingService().error('[IPC Security]', `Rejected unauthorized IPC request on ${channel}: missing frame URL`)
    throw new Error(`Unauthorized IPC request on ${channel}: missing frame URL`)
  }

  const isDev = !app?.isPackaged || process.env.NODE_ENV === 'development'
  const isAllowedDev = isDev && (frameUrl.startsWith('http://localhost:') || frameUrl.startsWith('http://127.0.0.1:'))
  const isAllowedApp = frameUrl.startsWith('file://') || frameUrl.startsWith('app://') || frameUrl.startsWith('local-artwork://')

  if (!isAllowedDev && !isAllowedApp) {
    getLoggingService().error('[IPC Security]', `Rejected unauthorized IPC request on ${channel} from frame URL: ${frameUrl}`)
    throw new Error(`Unauthorized IPC sender frame for ${channel}: ${frameUrl}`)
  }
}

/** Shared IPC boundary: authenticate, log, then propagate the original error. */
function beginIpcRequest(event: InvokeEvent, channel: string, options: HandlerOptions, synchronous = false): void {
  validateSenderFrame(event, channel)
  if (options.logCalls) {
    getLoggingService().info('[IPC]', `${channel} called${synchronous ? ' (sync)' : ''}`)
  }
}

function rethrowIpcFailure(channel: string, error: unknown, options: HandlerOptions): never {
  getLoggingService().error('[IPC]', `Error in ${channel}:`, getErrorMessage(error))
  options.onError?.(channel, error)
  throw error
}

function validatedIpcArguments(schema: z.ZodSchema<unknown>, args: unknown[], channel: string): unknown[] {
  const isTuple = schema instanceof z.ZodTuple
  const validated = validateInput(schema, isTuple ? args : args[0], channel)
  return isTuple && Array.isArray(validated) ? validated : [validated]
}

function registerAsyncIpcHandler<T>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<T>,
  options: HandlerOptions
): void {
  registerInvokeHandler(channel, async (event, ...args) => {
    try {
      beginIpcRequest(event, channel, options)
      // Event-aware handlers already accept authenticated web owners via the existing bridge.
      return await handler(event as IpcMainInvokeEvent, ...args)
    } catch (error) {
      rethrowIpcFailure(channel, error, options)
    }
  })
}

/**
 * Create a type-safe IPC handler with consistent validation and error handling.
 *
 * If the schema is a ZodTuple, it validates the entire arguments array.
 * Otherwise, it validates the first argument (args[0]).
 */
export function createValidatedIpcHandler<TSchema extends z.ZodSchema<unknown>, TReturn>(
  channel: string,
  schema: TSchema,
  handler: z.infer<TSchema> extends unknown[]
    ? (number extends z.infer<TSchema>['length']
        ? (arg: z.infer<TSchema>) => Promise<TReturn>
        : (...args: Extract<z.infer<TSchema>, unknown[]>) => Promise<TReturn>)
    : (arg: z.infer<TSchema>) => Promise<TReturn>,
  options: HandlerOptions = {}
): void {
  registerAsyncIpcHandler(channel, (_event, ...args) => {
    const validated = validatedIpcArguments(schema, args, channel)
    return (handler as unknown as (...args: unknown[]) => Promise<TReturn>)(...validated)
  }, options)

}

/**
 * Same as createValidatedIpcHandler but passes the Electron IpcMainInvokeEvent as the first argument.
 */
export function createValidatedIpcHandlerWithEvent<TSchema extends z.ZodSchema<unknown>, TReturn>(
  channel: string,
  schema: TSchema,
  handler: z.infer<TSchema> extends unknown[]
    ? (number extends z.infer<TSchema>['length']
        ? (event: IpcMainInvokeEvent, arg: z.infer<TSchema>) => Promise<TReturn>
        : (event: IpcMainInvokeEvent, ...args: Extract<z.infer<TSchema>, unknown[]>) => Promise<TReturn>)
    : (event: IpcMainInvokeEvent, arg: z.infer<TSchema>) => Promise<TReturn>,
  options: HandlerOptions = {}
): void {
  registerAsyncIpcHandler(channel, (event, ...args) => {
    const validated = validatedIpcArguments(schema, args, channel)
    return (handler as unknown as (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<TReturn>)(event, ...validated)
  }, options)

}

/**
 * Create a type-safe IPC handler with consistent error handling
 */
export function createIpcHandler<TArgs extends unknown[], TReturn>(
  channel: string,
  handler: (...args: TArgs) => Promise<TReturn>,
  options: HandlerOptions = {}
): void {
  registerAsyncIpcHandler(channel, (_event, ...args) => handler(...(args as TArgs)), options)

}

/**
 * Create a type-safe IPC handler that receives the event object
 * Use this when you need access to the IpcMainInvokeEvent (e.g., to get the sender window)
 *
 * @example
 * createIpcHandlerWithEvent('dialog:open', async (event, options) => {
 *   const win = BrowserWindow.fromWebContents(event.sender)
 *   return await dialog.showOpenDialog(win!, options)
 * })
 */
export function createIpcHandlerWithEvent<TArgs extends unknown[], TReturn>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TReturn>,
  options: HandlerOptions = {}
): void {
  registerAsyncIpcHandler(channel, (event, ...args) => handler(event, ...(args as TArgs)), options)

}

/**
 * Create a synchronous IPC handler (for quick, non-blocking operations)
 * Use sparingly - prefer async handlers in most cases
 */
export function createSyncHandler<TArgs extends unknown[], TReturn>(
  channel: string,
  handler: (...args: TArgs) => TReturn,
  options: HandlerOptions = {}
): void {
  registerInvokeHandler(channel, (event, ...args) => {
    try {
      beginIpcRequest(event, channel, options, true)
      return handler(...(args as TArgs))
    } catch (error) {
      rethrowIpcFailure(channel, error, options)
    }
  })

}

/**
 * Register multiple handlers at once from a handler map
 *
 * @example
 * registerHandlers({
 *   'sources:list': async () => db.getSources(),
 *   'sources:get': async (id: string) => db.getSource(id),
 *   'sources:add': async (config: SourceConfig) => sourceManager.addSource(config),
 * })
 */
export function registerHandlers(
  handlers: Record<string, (...args: unknown[]) => Promise<unknown>>,
  options: HandlerOptions = {}
): void {
  for (const [channel, handler] of Object.entries(handlers)) {
    createIpcHandler(channel, handler, options)
  }
}

/**
 * Register standard list and count IPC handlers for a resource with schema validation.
 */
export function registerListHandlers<T, TFilters>(
  baseChannel: string,
  listFn: (filters: TFilters) => T[] | Promise<T[]>,
  countFn: (filters: TFilters) => number | Promise<number>,
  filtersSchema: z.ZodSchema<TFilters>,
  options: HandlerOptions = {}
): void {
  createValidatedIpcHandler(`${baseChannel}:list`, filtersSchema, async (filters: TFilters) => listFn(filters), options)
  createValidatedIpcHandler(`${baseChannel}:count`, filtersSchema, async (filters: TFilters) => countFn(filters), options)
}
