---
# noinspection YAMLUnresolvedAlias
globs: **/*.ts, **/*.tsx, **/*.d.ts
---

# TypeScript Coding Style

## Type Safety

You **MUST** use explicit types on all function signatures (parameters and return types) and on exported constants/variables.

- Prefer `interface` for object shapes that may be extended; `type` for unions, intersections, and mapped types
- Use `unknown` over `any` for truly dynamic values; narrow with type guards
- Never use `any` without a comment explaining why and a plan to remove it
- Use strict null checks; prefer `value | null` or `value | undefined` over optional fields when the distinction matters
- Use const assertions (`as const`) for literal types and readonly tuples

## Modern TypeScript

- Use `const` by default, `let` only for reassignment, never `var`
- Use optional chaining (`a?.b`) instead of `a && a.b`, and `??` for defaults
- Use `satisfies` when you want both type checking and inference
- Use `globalThis` instead of `window`, `self` or `global`
- Use `replaceAll` instead of `replace` with a global regex
- Pass a compare function to every `sort` and `toSorted`
- In a regex, write `\d` and `\w` instead of `[0-9]` and `[A-Za-z0-9_]`, and group alternatives next to an anchor: `^(?:a|b)$`
- Never nest template literals; build the inner part in a named variable first
- With an `else` branch, write the condition positively: `if (ready) a() else b()`
- Throw `TypeError` when a type check fails, and name the `catch` parameter `error`
- Merge imports from the same module into one statement

## Imports

- Use ES modules (`import`/`export`) exclusively
- Order: external dependencies, internal modules, local files, type-only imports
- Use `import type` for type-only imports to enable better tree-shaking
- Never import entire libraries when you only need specific functions
- Use path aliases (from `tsconfig.json`) for cleaner imports

## Naming

- `camelCase` for variables, functions, and methods
- `PascalCase` for classes, interfaces, type aliases, and enums
- `SCREAMING_SNAKE_CASE` for module-level constants
- Prefix private class fields with `#` or use TypeScript's `private` keyword
- Do not prefix interfaces with `I` (e.g., use `User` not `IUser`)

## Idioms

- Use type guards and type predicates for narrowing
- Prefer discriminated unions over enums for state machines
- Use `readonly` for immutable data structures
- Prefer composition over inheritance; use interfaces for contracts

## React components, hooks, library

Type component props as read-only (`Readonly<Props>`) and declare only the props the component reads. Prefer a native element over an ARIA role (`<button>`, not `<div role="button">`), and give every heading visible text.

Before creating a new React component, hook, or library, check if one already exists in the `shared` folder that performs the same function. If it does, use that one. If it doesn't exist in the `shared` folder but you find a component that does the same thing elsewhere, consider whether it makes sense to move it to the `shared` folder; if so, move it, adjust it to meet the new requirements, and update existing imports to point to the `shared` location. Do not duplicate existing components, hooks, or libraries. Shared hooks must be placed in the `shared/hooks` folder, not in `libs`.

A `.tsx` file **MUST** contain only one component that returns JSX. The only exception is a Skeleton component that belongs to the main component, for example `Card` and `CardSkeleton` in the same file. If you need another component that returns JSX, you **MUST** create it in a new file instead of adding it to the existing one.

You **SHOULD NOT** use inline `style` props when a class or a stylesheet rule can express the same styling.

You **SHOULD NOT** pass inline functions to event props. Define a named handler and pass it, for example `onClick={handleClick}`.