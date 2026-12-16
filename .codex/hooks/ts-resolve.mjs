import { registerHooks } from 'node:module'

const EXTENSIONLESS_RELATIVE = /^\.\.?\/(?:.*\/)?[^./]+$/

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromTypeScript = context.parentURL?.endsWith('.ts') ?? false
    if (fromTypeScript && EXTENSIONLESS_RELATIVE.test(specifier)) return nextResolve(`${specifier}.ts`, context)
    return nextResolve(specifier, context)
  },
})
