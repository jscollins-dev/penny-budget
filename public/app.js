const key = document.querySelector('meta[name="vapid-key"]')?.getAttribute("content");

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

function bytes(value) {
  const pad = value.length % 4 === 0 ? "" : "=".repeat(4 - (value.length % 4));
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

document.querySelector("#enable-push")?.addEventListener("click", async () => {
  if (!key || !("PushManager" in window)) return;
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return;
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: bytes(key),
  });
  const json = subscription.toJSON();
  await fetch("/api/push/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      endpoint: subscription.endpoint,
      keys: json.keys,
      deviceLabel: navigator.userAgent.slice(0, 80),
    }),
  });
  location.reload();
});

/* Small progressive enhancements. Every form still works as a plain post without any of this. */

// Move-money dialog: the buttons are plain links to /?move=1 without JS.
document.addEventListener("click", (event) => {
  const link = event.target.closest?.("[data-open], [data-close]");
  if (!link) return;
  if (link.hasAttribute("data-close")) {
    const dialog = link.closest("dialog");
    if (!dialog || typeof dialog.close !== "function") return;
    event.preventDefault();
    dialog.close();
    return;
  }
  const dialog = document.getElementById(link.getAttribute("data-open"));
  if (!dialog || typeof dialog.showModal !== "function") return;
  event.preventDefault();
  const to = link.getAttribute("data-to");
  const amount = link.getAttribute("data-amount");
  if (to) dialog.querySelector('[name="to_id"]').value = to;
  if (amount) dialog.querySelector('[name="amount"]').value = amount;
  if (dialog.open) dialog.close();
  dialog.showModal();
});

async function post(form) {
  const response = await fetch(form.action, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(new FormData(form)).toString(),
  });
  return response;
}

// Assigned amounts save on blur or Enter, then the budget numbers refresh in place.
function bindAssign(form) {
  const input = form.querySelector('input[name="assigned"]');
  let busy = false;
  const save = async () => {
    if (busy || input.value.trim() === input.dataset.initial) return;
    busy = true;
    form.classList.add("saving");
    form.classList.remove("failed");
    let swapped = false;
    try {
      const response = await post(form);
      const doc = new DOMParser().parseFromString(await response.text(), "text/html");
      if (new URL(response.url).searchParams.has("error")) {
        form.classList.add("failed");
        form.title = doc.querySelector(".note")?.textContent.trim() ?? "Could not save";
      } else {
        for (const sel of ["[data-budget]", ".budget-bar"]) {
          const next = doc.querySelector(sel);
          document.querySelector(sel)?.replaceWith(next);
        }
        document.querySelector(".note.soft-neg")?.remove();
        const warn = doc.querySelector(".note.soft-neg");
        if (warn) document.querySelector(".budget-bar").after(warn);
        document.querySelectorAll("form.assign-form").forEach(bindAssign);
        swapped = true;
      }
    } catch {
      form.classList.add("failed");
    } finally {
      busy = false;
      if (!swapped) form.classList.remove("saving");
    }
  };
  input.addEventListener("blur", save);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      input.blur();
    }
  });
  input.addEventListener("focus", () => input.select());
}
document.querySelectorAll("form.assign-form").forEach(bindAssign);

// A category chosen on a transaction saves at once.
document.querySelectorAll("select[data-autosubmit]").forEach((select) => {
  select.addEventListener("change", async () => {
    const form = select.form;
    form.classList.remove("saved", "failed");
    try {
      const response = await post(form);
      if (!response.ok || new URL(response.url).searchParams.has("error")) throw new Error("save failed");
      form.classList.add("saved");
      select.closest("tr")?.classList.toggle("uncat", select.value === "");
    } catch {
      form.classList.add("failed");
    }
  });
});

// Select-all for bulk categorize.
document.querySelector("[data-select-all]")?.addEventListener("change", (event) => {
  document.querySelectorAll('input[name="id"][form="bulk"]').forEach((box) => {
    box.checked = event.target.checked;
  });
});
