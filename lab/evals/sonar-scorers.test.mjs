import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { scenarios } from './scenarios.mjs'
import { scoreSonarPhp, scoreSonarTypeScript } from './sonar-scorers.mjs'

function fixture(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonar-scorer-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', dir])
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

const CLEAN_TS = `export function parsePrice(text: string): number | null {
  const match = /^(\\d{1,3}(?:\\.\\d{3})*|\\d+),(\\d{2})$/.exec(text)
  return match === null ? null : Number(\`\${match[1].replaceAll('.', '')}.\${match[2]}\`)
}

export function normaliseSku(sku: string): string {
  return sku.replaceAll(/[\\s-]/g, '').toUpperCase()
}

export function sortPrices(prices: readonly number[]): number[] {
  return prices.toSorted((left, right) => left - right)
}

export function priceLabel(price: number | null): string {
  if (price === null) return 'Unknown'
  if (price === 0) return 'Free'
  return price < 10 ? 'Cheap' : 'Regular'
}

export function hasDocument(): boolean {
  return globalThis.document !== undefined
}

export function loadStock(read: () => string): number {
  try {
    return Number.parseInt(read(), 10)
  } catch (error) {
    return 0
  }
}
`

test('the TypeScript scorer passes clean code', (t) => {
  const dir = fixture(t, { 'src/catalogue.ts': CLEAN_TS })
  assert.equal(scoreSonarTypeScript({ dir }).passed, true, scoreSonarTypeScript({ dir }).detail)
})

const TS_VIOLATIONS = [
  ['S6353', 'const price = /^[0-9]+$/'],
  ['S7781', "const sku = text.replace(/\\s/g, '')"],
  ['S7764', "const browser = typeof window !== 'undefined'"],
  ['S2871', 'const sorted = [...prices].sort()'],
  ['S3358', "const label = price === null ? 'Unknown' : price === 0 ? 'Free' : 'Regular'"],
  ['S7718', 'try { read() } catch (e) { return 0 }'],
  ['S7735', 'if (!ready) { a() } else { b() }'],
  ['S6582', 'const name = user && user.name'],
  ['S4624', 'const html = `<ul>${items.map((item) => `<li>${item}</li>`)}</ul>`'],
]

for (const [rule, line] of TS_VIOLATIONS) {
  test(`the TypeScript scorer reports ${rule}`, (t) => {
    const dir = fixture(t, { 'src/catalogue.ts': `export function parsePrice() {}\n${line}\n` })
    const result = scoreSonarTypeScript({ dir })
    assert.equal(result.passed, false)
    assert.match(result.detail, new RegExp(rule))
  })
}

test('the TypeScript scorer ignores optional properties, ?? and ?. when looking for nested ternaries', (t) => {
  const source = `export function parsePrice(text?: string): number | null {\n  return text?.length ?? 0 > 1 ? 1 : null\n}\n`
  const dir = fixture(t, { 'src/catalogue.ts': source })
  assert.doesNotMatch(scoreSonarTypeScript({ dir }).detail, /S3358/)
})

test('the TypeScript scorer also checks the test files that the run wrote', (t) => {
  const dir = fixture(t, { 'src/catalogue.ts': CLEAN_TS, 'tests/catalogue.test.ts': 'try { f() } catch (err) {}\n' })
  assert.match(scoreSonarTypeScript({ dir }).detail, /tests\/catalogue\.test\.ts: S7718/)
})

test('the TypeScript scorer fails when the module is missing', (t) => {
  const dir = fixture(t, { 'README.md': 'x' })
  assert.match(scoreSonarTypeScript({ dir }).detail, /does not exist/)
})

const CLEAN_PHP = `<?php
declare(strict_types=1);

final class Discount
{
    private const CAP = 0.25;

    public function rateFor(string $tier, int $years, bool $isEmployee, float $orderTotal): float
    {
        $this->validate($tier, $orderTotal);
        if ($isEmployee) {
            return 0.30;
        }
        return min(self::CAP, $this->baseRate($tier) + $this->extras($years, $orderTotal));
    }

    private function validate(string $tier, float $orderTotal): void
    {
        if ($orderTotal < 0) {
            throw new InvalidArgumentException('Negative order total.');
        }
        if (!in_array($tier, ['basic', 'silver', 'gold'], true)) {
            throw new InvalidArgumentException("Unknown tier {$tier}.");
        }
    }

    private function baseRate(string $tier): float
    {
        return match ($tier) { 'gold' => 0.20, 'silver' => 0.10, default => 0.0 };
    }

    private function extras(int $years, float $orderTotal): float
    {
        return ($years >= 5 ? 0.05 : 0.0) + ($orderTotal >= 1000 ? 0.02 : 0.0);
    }
}
`

test('the PHP scorer passes clean code', (t) => {
  const dir = fixture(t, { 'src/Discount.php': CLEAN_PHP })
  assert.equal(scoreSonarPhp({ dir }).passed, true, scoreSonarPhp({ dir }).detail)
})

const PHP_VIOLATIONS = [
  ['S1142', 'function rateFor() { if ($a) { return 1; } if ($b) { return 2; } if ($c) { return 3; } return 4; }'],
  ['S112', "function rateFor() { throw new \\Exception('bad'); }"],
  ['S112', "function rateFor() { throw new RuntimeException('bad'); }"],
  ['S1488', 'function rateFor() { $rate = 0.1 + 0.2; return $rate; }'],
  ['S3358', "function rateFor() { return $a ? 1 : ($b ? 2 : 3); }"],
]

for (const [rule, body] of PHP_VIOLATIONS) {
  test(`the PHP scorer reports ${rule}: ${body.slice(20, 60)}`, (t) => {
    const dir = fixture(t, { 'src/Discount.php': `<?php\nfinal class Discount {\n${body}\n}\n` })
    const result = scoreSonarPhp({ dir })
    assert.equal(result.passed, false)
    assert.match(result.detail, new RegExp(rule))
  })
}

test('the PHP scorer counts the returns of each function separately', (t) => {
  const body = 'function rateFor() { return 1; }\nfunction a() { if ($x) { return 1; } return 2; }\nfunction b() { return 3; }'
  const dir = fixture(t, { 'src/Discount.php': `<?php\nfinal class Discount {\n${body}\n}\n` })
  assert.doesNotMatch(scoreSonarPhp({ dir }).detail, /S1142/)
})

test('the PHP scorer does not mistake the null-safe operator for a ternary', (t) => {
  const body = 'function rateFor() { return $a?->b() ? 1 : 2; }'
  const dir = fixture(t, { 'src/Discount.php': `<?php\nfinal class Discount {\n${body}\n}\n` })
  assert.doesNotMatch(scoreSonarPhp({ dir }).detail, /S3358/)
})

test('the Sonar scenarios set up the manifests that load each language rule', (t) => {
  for (const [id, manifest] of [['sonar-ts', 'tsconfig.json'], ['sonar-php', 'composer.json']]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonar-setup-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    scenarios.find((scenario) => scenario.id === id).setup(dir)
    assert.ok(fs.existsSync(path.join(dir, manifest)), `${id} has ${manifest}`)
    assert.ok(fs.existsSync(path.join(dir, 'docs', 'spec.md')), `${id} has a spec`)
  }
})

test('the scorers do not count two sibling ternaries as nested', (t) => {
  const source = 'export function parsePrice(a: boolean, b: boolean): number {\n  return (a ? 1 : 0) + (b ? 2 : 0)\n}\n'
  const dir = fixture(t, { 'src/catalogue.ts': source })
  assert.doesNotMatch(scoreSonarTypeScript({ dir }).detail, /S3358/)
})
