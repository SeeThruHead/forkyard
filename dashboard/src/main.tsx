import { RegistryProvider } from "@effect/atom-react"
import { createRoot } from "react-dom/client"
import { App } from "./App.tsx"

const root = document.getElementById("root")

if (!root) throw new Error("index.html has no #root element to render the dashboard into")

createRoot(root).render(
  <RegistryProvider>
    <App />
  </RegistryProvider>
)
