import { tearVitestPlugin } from "@anomaly/tear/vitest"
import { defineConfig } from "vitest/config"

const tearRegressions = "test/tear/regressions/**/*.test.ts"

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["test/**/*.test.ts"], exclude: [tearRegressions] } },
      { plugins: [tearVitestPlugin()], test: { name: "tear", include: [tearRegressions] } }
    ]
  }
})
