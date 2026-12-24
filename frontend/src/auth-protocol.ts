// Auth event and prompt shapes forwarded by the coconut-login helper.
export interface AuthEvent {
  type: 'info' | 'auth_url' | 'device_code' | 'progress'
  message?: string
  url?: string
  /** Device-code flows carry the sign-in page here. */
  verificationUri?: string
  userCode?: string
  verifier?: string
  interval?: number
  expiresInSeconds?: number
}

export interface AuthPrompt {
  type: 'text' | 'secret' | 'select' | 'manual_code'
  /** The question (pi uses `message`; `label` is kept as a fallback). */
  message?: string
  label?: string
  placeholder?: string
  options?: { id: string; label: string }[]
}

export interface CredentialInfo {
  providerId: string
  type: 'oauth' | 'api_key'
}
