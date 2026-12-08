import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/state/schema/center.ts',
  out: './src/state/migrations/center',
})
