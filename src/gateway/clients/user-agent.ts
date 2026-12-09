import { env } from '@/gateway/config'

/** Longest client User-Agent kept; anything after it is dropped. */
export const MAX_CLIENT_USER_AGENT = 256

// Control characters (CR and LF included) would make the outbound header
// invalid, so they are replaced with spaces before the value is used.
const withoutControlCharacters = (value: string): string =>
  Array.from(value, (char) => {
    const code = char.charCodeAt(0)
    return code < 0x20 || code === 0x7f ? ' ' : char
  }).join('')

/**
 * The User-Agent the gateway sends to Milo: the caller's User-Agent followed
 * by the gateway's own product token, so Milo's audit events name the real
 * client (cloud-portal, a desktop app, a script) and that it came through the
 * gateway. With no caller value, only the gateway's token is sent.
 *
 * The caller's value is untrusted text, as it is for any Kubernetes client:
 * it is cleaned of control characters and capped at MAX_CLIENT_USER_AGENT.
 */
export function outboundUserAgent(clientUserAgent?: string | null): string {
  const gateway = `graphql-gateway/${env.version}`
  const client = withoutControlCharacters(clientUserAgent ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CLIENT_USER_AGENT)
    .trim()
  return client ? `${client} ${gateway}` : gateway
}
