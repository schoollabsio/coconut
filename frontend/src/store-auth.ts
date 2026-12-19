/**
 * storeAuth — the provider-auth slice of UIState.
 *
 * Auth state is driven by auth.* commands + auth.login.* events, never by the
 * backend snapshot, so it lives as free functions over a minimal ctx — the
 * same shape as storeClocks: UIStore owns the state, this module owns the
 * rules. Kept out of store.ts so the single-writer store stays focused and
 * the rules can be unit-tested in isolation.
 */
import type { AuthLoginStartPayload, AuthModel, AuthStatusResult } from './protocol'
import type { UIState } from './store-state'

/** The slice of UIStore the auth actions may touch. */
export interface AuthCtx {
  state: UIState
  set(patch: Partial<UIState>): void
}

/** Set the cached credential status. Any login flow that already finished is
 *  superseded by the new snapshot; an in-flight flow stays live. */
export function setAuthStatus(ctx: AuthCtx, status: AuthStatusResult | null): void {
  const a = ctx.state.auth
  const login = a.login && a.login.result === null ? a.login : null
  ctx.set({
    auth: {
      ...a,
      status,
      modelsByProvider: a.modelsByProvider,
      login,
    },
  })
}

/** Cache one provider's auth.models result (per-provider map: the composer
 *  combobox lists every signed-in provider, the Provider pane the selected). */
export function setAuthModels(ctx: AuthCtx, models: AuthModel[], provider: string): void {
  ctx.set({
    auth: { ...ctx.state.auth, modelsByProvider: { ...ctx.state.auth.modelsByProvider, [provider]: models } },
  })
}

/** Drop every cached auth.models result so the next read refetches it —
 *  called when settings change, since models.json may have been rewritten.
 *  Also bumps the generation so in-flight fetches issued before the wipe
 *  drop their late response instead of repopulating the cleared cache. */
export function clearAuthModels(ctx: AuthCtx): void {
  ctx.set({
    auth: {
      ...ctx.state.auth,
      modelsByProvider: {},
      modelsGeneration: ctx.state.auth.modelsGeneration + 1,
    },
  })
}

/** Begin tracking a login flow (from the auth.login response). */
export function beginAuthLogin(ctx: AuthCtx, payload: AuthLoginStartPayload & { loginId: string }): void {
  ctx.set({
    auth: {
      ...ctx.state.auth,
      login: { loginId: payload.loginId, provider: payload.provider, steps: [], prompt: null, result: null },
    },
  })
}

/** Drop a finished flow (user closed the panel after the outcome). */
export function clearAuthLogin(ctx: AuthCtx): void {
  ctx.set({ auth: { ...ctx.state.auth, login: null } })
}
