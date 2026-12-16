import { registerHooks } from 'node:module'

// The git-guard modules are TypeScript ES modules from the Claude harness.
// They import each other without an extension, and no package.json next to
// them says "type": "module", so a package.json higher up (for example one
// with "type": "commonjs" in a parent folder) would decide their format.
// These hooks add the extension and always load a .ts file as an ES module.
const EXTENSIONLESS_RELATIVE = /^\.\.?\/(?:.*\/)?[^./]+$/

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromTypeScript = context.parentURL?.endsWith('.ts') ?? false
    const resolved = fromTypeScript && EXTENSIONLESS_RELATIVE.test(specifier) ? nextResolve(`${specifier}.ts`, context) : nextResolve(specifier, context)
    if (resolved.url.startsWith('file:') && resolved.url.endsWith('.ts')) return { ...resolved, format: 'module-typescript' }
    return resolved
  },
})
