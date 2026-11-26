/**
 * Ambient merge for the host surfaces this plugin touches. Kept as a module
 * file (`import type`) so the `declare module` block MERGES with the real
 * declarations instead of shadowing them.
 */
import type {} from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host-side connection service (fetch-route registration). */
    connection: {
      fetch: {
        register(route: {
          path: string
          methods: Array<'GET' | 'HEAD' | 'POST'>
          requestBody: 'buffered' | 'streaming'
          fetch: (request: Request) => Promise<Response>
        }): () => void
      }
    }
  }
}
