import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/state/schema/aggregate.ts',
  out: './src/state/migrations/aggregate',
})
