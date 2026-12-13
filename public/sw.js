self.addEventListener("push", (event) => {
  let payload = { title: "Penny", body: "Open Penny", url: "/bills" };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch {
    payload.body = event.data ? event.data.text() : payload.body;
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      data: { url: payload.url || "/bills" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url || "/bills";
  event.waitUntil(self.clients.openWindow(url));
});
