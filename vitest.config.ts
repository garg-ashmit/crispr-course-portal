import { defineConfig } from 'vitest/config';

// Integration test files share one database and TRUNCATE tables: run files one after another.
export default defineConfig({ test: { fileParallelism: false } });
