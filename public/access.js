// The desktop supplies its owner header outside the renderer. A browser tab
// receives a short-lived session credential in exchange for a single-use code.
(async function () {
  const request = window.fetch.bind(window);
  let key = sessionStorage.getItem("jarvis.sessionKey");
  const form = document.createElement("dialog");
  form.innerHTML =
    '<form><h2>Connect to JARVIS</h2><p>Run <code>npm run connect</code> in the service folder.</p><label>One-time code <input autocomplete="off" type="password" required></label> <button>Connect</button><p role="status"></p></form>';
  const input = form.querySelector("input");
  const status = form.querySelector("[role=status]");
  form.addEventListener("cancel", (e) => e.preventDefault());
  document.body.append(form);
  form.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const response = await request("/api/pair", {
        method: "POST",
        headers: { Authorization: "Bearer " + input.value.trim() },
      });
      input.value = "";
      if (!response.ok) {
        status.textContent = "Invalid or expired code. Request another code.";
        return;
      }
      sessionStorage.setItem("jarvis.sessionKey", await response.text());
      location.reload();
    } catch {
      status.textContent = "The local service is unavailable.";
    }
  };
  window.fetch = async (resource, options = {}) => {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/"))
      return request(resource, options);
    const headers = new Headers(
      options.headers || (resource instanceof Request ? resource.headers : undefined),
    );
    if (key) headers.set("Authorization", "Bearer " + key);
    const result = await request(resource, { ...options, headers, redirect: "error" });
    if (result.status === 401 && !form.open) {
      sessionStorage.removeItem("jarvis.sessionKey");
      form.showModal();
    }
    return result;
  };
  if (!(await fetch("/api/service")).ok) return;
  const script = document.createElement("script");
  script.onload = () => {
    const desk = document.createElement("script");
    desk.src = "/desk.js";
    document.head.append(desk);
  };
  script.src = "/app.js";
  document.head.append(script);
})();
