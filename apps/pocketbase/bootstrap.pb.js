onBootstrap((event) => {
  event.next();

  const installer = "__pbinstaller@example.com";
  const admins = event.app.findRecordsByFilter("_superusers", "email != {:installer}", "", 1, 0, {
    installer,
  });
  if (admins.length) return;

  const email = $os.getenv("POCKETBASE_ADMIN_EMAIL");
  const password = $os.getenv("POCKETBASE_ADMIN_PASSWORD");
  if (!email || !password) {
    throw new Error("POCKETBASE_ADMIN_EMAIL and POCKETBASE_ADMIN_PASSWORD are required.");
  }
  if (email.toLowerCase().trim() === installer) {
    throw new Error("POCKETBASE_ADMIN_EMAIL must differ from the PocketBase installer account.");
  }

  const admin = new Record(event.app.findCollectionByNameOrId("_superusers"));
  admin.setEmail(email);
  admin.setPassword(password);
  event.app.save(admin);
});

routerAdd("GET", "/health", (event) => event.string(200, "ok"));
routerAdd("GET", "/{$}", (event) => event.redirect(302, "/_/"));
