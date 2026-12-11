const origin = import.meta.env.VITE_AUTH_API_ORIGIN as string

const element = <T extends Element>(selector: string) => {
  const found = document.querySelector<T>(selector)

  if (!found) throw new Error(`index.html has no ${selector}`)

  return found
}

element("#origin").textContent = origin

element("#branch").textContent = location.hostname.split(".")[1] ?? ""

element<HTMLFormElement>("#login").addEventListener("submit", async (event) => {
  event.preventDefault()
  const email = String(new FormData(event.target as HTMLFormElement).get("email"))

  const response = await fetch(`${origin}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email })
  })

  location.href = (await response.json()).redirect
})
