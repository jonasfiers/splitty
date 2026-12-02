import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { useAuth } from '../context/AuthContext'
import client from '../api/client'
import Field from '../components/Field/Field.jsx'

// The mailed link plus the password chosen at sign-up (2026-12-02): the link
// proves the inbox, the password that this is who signed up. Someone who got
// this mail without signing up never had that password: "Forgot password"
// gives them the account instead (a reset verifies the address too).
export default function VerifyEmailPage() {
  const [searchParams] = useSearchParams()
  const token = searchParams.get('token')
  const { updateToken } = useAuth()
  const navigate = useNavigate()

  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [expired, setExpired] = useState(!token)
  const [done, setDone] = useState(false)

  const handleSubmit = async e => {
    e.preventDefault()
    setError('')
    setLoading(true)
    try {
      const res = await client.post('/auth/verify-email', { token, password })
      updateToken(res.data.token)
      setDone(true)
      setTimeout(() => navigate('/'), 1200)
    } catch (err) {
      if (err.response?.data?.code === 'WRONG_PASSWORD') setError(err.response.data.error)
      else if (err.response?.status === 400) setExpired(true)
      else setError(err.response?.data?.error || 'Something went wrong. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="auth-page">
      <img src="/cat-avatar.svg" alt="cat-icon" className="app-login-logo-desktop" />
      <div className="auth-card">
        <img src="/cat-avatar.svg" alt="cat-icon" className="app-login-logo-app" />
        <h1>Split<span>ty</span></h1>
        {done ? (
          <>
            <h2>Email verified</h2>
            <p className="auth-message">Your account is active. Signing you in…</p>
          </>
        ) : expired ? (
          <>
            <h2>Link expired</h2>
            <p className="auth-message auth-message-gap">
              This verification link is invalid or has expired. Try signing in to request a new one.
            </p>
            <p className="auth-footer"><Link to="/login">Back to sign in</Link></p>
          </>
        ) : (
          <>
            <h2>Confirm your email</h2>
            <p className="auth-message auth-message-gap">
              Enter the password you chose when you signed up to activate your account.
            </p>
            <form onSubmit={handleSubmit}>
              <Field label="Password">
                <input
                  type="password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  autoComplete="current-password"
                  required
                  autoFocus
                />
              </Field>
              {error && <p className="error">{error}</p>}
              <button className="btn btn-primary btn-block" type="submit" disabled={loading}>
                {loading ? 'Verifying…' : 'Verify and sign in'}
              </button>
            </form>
            <p className="auth-footer">
              Didn’t sign up yourself, or forgot the password? <Link to="/forgot-password">Set a new password</Link>
            </p>
          </>
        )}
      </div>
    </div>
  )
}
