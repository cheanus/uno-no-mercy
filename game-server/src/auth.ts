/// <reference types="@cloudflare/workers-types" />

export interface AuthEnv {
    SUPABASE_URL: string
    SUPABASE_ANON_KEY: string
}

export interface VerifiedToken {
    userId: string
    /** Supabase anonymous sign-in (guest without a claimed account). */
    isAnonymous: boolean
}

/**
 * Verify a Supabase access token by introspection against the auth server.
 * The project signs tokens with the legacy HS256 scheme (no public JWKS), so
 * asking Supabase is the zero-secret, revocation-aware way to validate. Joins
 * are rare enough that one HTTP round trip per auth frame is fine.
 */
export async function verifySupabaseToken(token: string, env: AuthEnv): Promise<VerifiedToken | null> {
    if (!token) return null
    const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
        headers: {
            Authorization: `Bearer ${token}`,
            apikey: env.SUPABASE_ANON_KEY,
        },
    })
    if (!res.ok) return null
    const user = await res.json<{
        id?: string
        is_anonymous?: boolean
        app_metadata?: { provider?: string }
    }>()
    if (!user?.id) return null
    return {
        userId: user.id,
        isAnonymous: user.is_anonymous === true || user.app_metadata?.provider === 'anon',
    }
}
