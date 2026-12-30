/** #134 first-registration proof. Credentials live only in closures for this process/run.
 * Durable registration/host storage, refresh, reauthorization and account switching are NOT implemented.
 */
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto"
import { nonempty, object, positive, requestProofText, type ProofHTTPOptions } from "./siwc-http.ts"

const ISSUER = "https://auth.openai.com"
const RESOURCE = "https://api.openai.com/v1"
const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
export interface ProofSession {
  readonly subject: string
  readonly clientId: string
  getAccessToken(): string
  dispose(): void
}
interface RegistrationOptions extends ProofHTTPOptions {
  readonly hostId: string
  readonly redirectURI: string
  readonly now?: () => number
}

export function createRegistration(options: RegistrationOptions) {
  const redirect = new URL(options.redirectURI)
  if (
    redirect.protocol !== "http:" ||
    redirect.hostname !== "127.0.0.1" ||
    redirect.pathname !== "/auth/callback" ||
    redirect.search ||
    redirect.hash ||
    redirect.username ||
    redirect.password ||
    !redirect.port
  )
    throw new Error("Proof requires an exact HTTP 127.0.0.1 /auth/callback URI with port")
  nonempty(options.hostId)
  const now = options.now ?? Date.now
  const state = randomBytes(32).toString("base64url")
  const nonce = randomBytes(32).toString("base64url")
  let verifier = randomBytes(32).toString("base64url")
  const startedAt = now()
  let consumed = false
  const authorization = new URL(`${ISSUER}/api/accounts/authorize`)
  authorization.search = new URLSearchParams({
    client_id: "dynamic_agent_client",
    agent_name_hint: "Bashwink",
    ext_agent_host_id: options.hostId,
    response_type: "code",
    redirect_uri: options.redirectURI,
    scope: SCOPES,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString()
  return {
    authorizationURL: authorization.toString(),
    async finish(callbackURL: string): Promise<ProofSession> {
      if (consumed) throw new Error("Registration attempt already consumed")
      consumed = true
      try {
        if (now() - startedAt >= 5 * 60_000 || now() < startedAt)
          throw new Error("Registration attempt expired")
        const cb = new URL(callbackURL)
        if (
          cb.origin !== redirect.origin ||
          cb.pathname !== redirect.pathname ||
          cb.hash ||
          cb.username ||
          cb.password
        )
          throw new Error("Invalid callback URI")
        for (const key of ["state", "code", "client_id", "error", "scope"])
          if (cb.searchParams.getAll(key).length > 1) throw new Error("Duplicate callback field")
        if (cb.searchParams.get("state") !== state) throw new Error("Callback state mismatch")
        if (cb.searchParams.has("error")) throw new Error("Authorization declined or failed")
        const clientId = nonempty(cb.searchParams.get("client_id"))
        if (!/^oaiapp_[a-zA-Z0-9_-]+$/.test(clientId))
          throw new Error("Registration has no issued client ID")
        const code = nonempty(cb.searchParams.get("code"))
        const result = await requestProofText(
          `${ISSUER}/api/accounts/oauth/token`,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              client_id: clientId,
              code,
              code_verifier: verifier,
              redirect_uri: options.redirectURI,
              resource: RESOURCE,
            }),
          },
          options,
        )
        const token = object(JSON.parse(result.text))
        if (token["token_type"] !== "Bearer") throw new Error("Invalid token type")
        const scopes = nonempty(token["scope"]).split(/\s+/)
        if (
          !["openid", "resource.invoke", "chatgpt.tokens.use.direct"].every((scope) =>
            scopes.includes(scope),
          )
        )
          throw new Error("ChatGPT plan permission scope missing")
        const lifetime = positive(token["expires_in"])
        const receivedAt = now()
        const id = nonempty(token["id_token"])
        const parts = id.split(".")
        if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
          throw new Error("Invalid ID token")
        const header = object(JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")))
        if (header["alg"] !== "RS256" || header["crit"] !== undefined)
          throw new Error("Invalid ID token algorithm")
        const kid = nonempty(header["kid"])
        const jwks = object(
          JSON.parse(
            (await requestProofText(`${ISSUER}/.well-known/jwks.json`, { method: "GET" }, options))
              .text,
          ),
        )
        if (!Array.isArray(jwks["keys"])) throw new Error("Invalid ID token keys")
        const keys = jwks["keys"]
          .map(object)
          .filter(
            (k) =>
              k["kid"] === kid &&
              k["kty"] === "RSA" &&
              (k["use"] === undefined || k["use"] === "sig") &&
              (k["alg"] === undefined || k["alg"] === "RS256"),
          )
        if (keys.length !== 1) throw new Error("Invalid ID token signing key")
        const key = createPublicKey({ key: keys[0]!, format: "jwk" })
        if (
          !verify(
            "RSA-SHA256",
            Buffer.from(`${parts[0]}.${parts[1]}`),
            key,
            Buffer.from(parts[2]!, "base64url"),
          )
        )
          throw new Error("Invalid ID token signature")
        const claims = object(JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")))
        const audience = claims["aud"]
        const audiences = typeof audience === "string" ? [audience] : audience
        if (
          claims["iss"] !== ISSUER ||
          !Array.isArray(audiences) ||
          !audiences.every((a) => typeof a === "string") ||
          !audiences.includes(clientId) ||
          (audiences.length > 1 && claims["azp"] !== clientId) ||
          (claims["azp"] !== undefined && claims["azp"] !== clientId) ||
          claims["nonce"] !== nonce ||
          typeof claims["exp"] !== "number" ||
          !Number.isFinite(claims["exp"]) ||
          claims["exp"] <= now() / 1000 ||
          (claims["nbf"] !== undefined &&
            (typeof claims["nbf"] !== "number" || claims["nbf"] > now() / 1000))
        )
          throw new Error("Invalid ID token identity claims")
        if (typeof claims["sub"] !== "string" || !claims["sub"].trim())
          throw new Error("Invalid ID token subject")
        const subject = claims["sub"]
        let accessToken = nonempty(token["access_token"])
        if (!/^[\x21-\x7E]+$/.test(accessToken)) throw new Error("Invalid access token")
        // Never retain the refresh/ID token or the raw token response in the returned session.
        return {
          subject,
          clientId,
          getAccessToken() {
            if (!accessToken || now() >= receivedAt + lifetime * 1000)
              throw new Error(
                "Proof session expired or disposed; sign in again (no refresh in proof)",
              )
            return accessToken
          },
          dispose() {
            accessToken = ""
          },
        }
      } catch (error) {
        // All messages here are ours; never propagate JSON parser/provider exception contents.
        if (
          error instanceof Error &&
          /^(Callback state mismatch|Authorization declined or failed|Registration attempt expired|Duplicate callback field|Invalid callback URI|Registration has no issued client ID|ChatGPT plan permission scope missing|Invalid ID token)/.test(
            error.message,
          )
        )
          throw error
        throw new Error("Registration failed; no credentials or remote error text recorded")
      } finally {
        verifier = ""
      }
    },
  }
}
