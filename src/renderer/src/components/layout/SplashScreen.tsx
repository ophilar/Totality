/**
 * SplashScreen Component
 *
 * Shows the logo on app launch (after first launch/onboarding), then fades out.
 */

import { useState, useEffect } from 'react'
import logoImage from '../../assets/logo.png'

interface SplashScreenProps {
  onComplete: () => void
}

export function SplashScreen({ onComplete }: SplashScreenProps) {
  const [fadeOut, setFadeOut] = useState(false)

  // Hold on the logo before fading out
  useEffect(() => {
    const timer = setTimeout(() => setFadeOut(true), 3000)
    return () => clearTimeout(timer)
  }, [])

  // Call onComplete after fade out
  useEffect(() => {
    if (fadeOut) {
      const timer = setTimeout(() => {
        onComplete()
      }, 600) // Match fade out duration
      return () => clearTimeout(timer)
    }
  }, [fadeOut, onComplete])

  return (
    <div
      className="fixed inset-0 z-200 flex items-center justify-center"
      style={{
        backgroundColor: '#000',
        opacity: fadeOut ? 0 : 1,
        transition: 'opacity 600ms ease-out',
      }}
    >
      <img
        src={logoImage}
        alt="Muximality application logo"
        className="object-contain"
        style={{ width: '400px', maxWidth: '80vw', maxHeight: '80vh' }}
      />
    </div>
  )
}
