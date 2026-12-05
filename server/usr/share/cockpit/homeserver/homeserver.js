// The "Home Server apps" page in Cockpit. Updates: shows whether a newer app catalog is out and
// installs it. Your apps: adds and removes apps. Both go through /usr/lib/homeserver/catalog.sh,
// which only uses catalog releases signed with the Home Server key.
const status = document.getElementById("status");
const updateButton = document.getElementById("update");
const updateBox = document.getElementById("update-box");
const updatePassword = document.getElementById("update-password");
const updateError = document.getElementById("update-error");
const log = document.getElementById("log");
const appsBox = document.getElementById("apps");
const change = document.getElementById("change");
const planText = document.getElementById("plan");
const password = document.getElementById("password");
const applyButton = document.getElementById("apply");
const error = document.getElementById("error");
const done = document.getElementById("done");
const catalog = "/usr/lib/homeserver/catalog.sh";
const appsPy = "/var/lib/homeserver/catalog/apps.py";

let store = null;      // apps.py store: groups, apps, installed
let wanted = new Set(); // what the owner ticked
let busy = false;

function setBusy(on) {
  busy = on;
  updateButton.disabled = on;
  applyButton.disabled = on;
  appsBox.querySelectorAll("input").forEach(box => { box.disabled = on || box.dataset.locked === "1"; });
}

function showLog() {
  log.hidden = false;
  log.textContent = "";
}

function append(data) {
  log.textContent += data;
  log.scrollTop = log.scrollHeight;
}

function check() {
  status.textContent = "Checking for updates...";
  cockpit.spawn([catalog, "status"], { err: "message" })
    .then(out => {
      const s = JSON.parse(out);
      if (s.latest === null) {
        status.textContent = `App catalog version ${s.installed ?? "unknown"}. Couldn't check for a newer one (no internet?).`;
        updateBox.hidden = true;
      } else if (s.installed === null || s.latest > s.installed) {
        status.textContent = `An update is available: app catalog version ${s.latest} (you have ${s.installed ?? "none"}).`;
        updateBox.hidden = false;
      } else {
        status.textContent = `Your apps are up to date (app catalog version ${s.installed}).`;
        updateBox.hidden = true;
      }
    })
    .catch(e => { status.textContent = `Couldn't check for updates: ${e.message}`; });
}

// The password is checked against the owner's account, then handed to the update so it can apply the
// apps' logins and links again.
function checkPassword(value) {
  return cockpit.spawn(["/usr/bin/sudo", "-S", "-k", "-v", "-p", ""], { err: "message" }).input(value + "\n");
}

updateButton.addEventListener("click", () => {
  updateError.hidden = true;
  if (!updatePassword.value) {
    updateError.textContent = "Type your password first.";
    updateError.hidden = false;
    return;
  }
  setBusy(true);
  checkPassword(updatePassword.value).then(() => {
    showLog();
    status.textContent = "Updating. This can take a while; the apps restart on their own.";
    // A sudo rule (/etc/sudoers.d/homeserver-catalog) allows exactly this, so it works without
    // turning on administrative access.
    return cockpit.spawn(["/usr/bin/sudo", "-n", catalog, "update"], { err: "out" })
      .input(updatePassword.value + "\n")
      .stream(append)
      .then(() => { updatePassword.value = ""; setBusy(false); check(); loadApps(); })
      .catch(() => {
        setBusy(false);
        status.textContent = "The update didn't finish. Your apps are back on the version they had.";
      });
  }, () => {
    setBusy(false);
    updateError.textContent = "That password isn't right.";
    updateError.hidden = false;
  });
});

function loadApps() {
  cockpit.spawn(["/usr/bin/python3", appsPy, "store"], { err: "message" })
    .then(out => {
      store = JSON.parse(out);
      wanted = new Set(store.installed);
      draw();
      return replan();
    })
    .catch(() => {
      appsBox.innerHTML = "<p>Adding and removing apps needs a newer app catalog. Update the apps above first.</p>";
    });
}

function draw() {
  appsBox.textContent = "";
  for (const group of store.groups) {
    const h = document.createElement("h3");
    h.textContent = group.name;
    const hint = document.createElement("p");
    hint.className = "hint";
    hint.textContent = group.description;
    appsBox.append(h, hint);
    for (const app of group.apps) {
      const row = document.createElement("label");
      row.className = "app";
      row.dataset.app = app.id;
      const box = document.createElement("input");
      box.type = "checkbox";
      box.dataset.app = app.id;
      const text = document.createElement("div");
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = app.name;
      const desc = document.createElement("div");
      desc.className = "desc";
      desc.textContent = app.description + (app.cost?.[0] ? ` · ${size(app.cost[0])} download` : "");
      const note = document.createElement("div");
      note.className = "note";
      text.append(name, desc, note);
      row.append(box, text);
      appsBox.append(row);
      box.addEventListener("change", () => {
        box.checked ? wanted.add(app.id) : wanted.delete(app.id);
        replan();
      });
    }
  }
}

function size(mb) {
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`;
}

function names(ids) {
  const all = Object.fromEntries(store.groups.flatMap(g => g.apps).map(a => [a.id, a.name]));
  return ids.map(id => all[id]).join(", ");
}

let planned = null;
function replan() {
  return cockpit.spawn(["/usr/bin/python3", appsPy, "plan", ...wanted], { err: "message" })
    .then(out => {
      planned = JSON.parse(out);
      const apps = new Set(planned.apps);
      for (const row of appsBox.querySelectorAll(".app")) {
        const id = row.dataset.app;
        const box = row.querySelector("input");
        const info = store.groups.flatMap(g => g.apps).find(a => a.id === id);
        const installed = store.installed.includes(id) || Boolean(info.system);
        const on = info.always || apps.has(id);
        box.checked = on;
        // Always-installed apps, and apps another ticked app needs, can't be unticked.
        const locked = info.always || (id in planned.needed);
        box.dataset.locked = locked ? "1" : "0";
        box.disabled = busy || locked;
        row.querySelector(".note").textContent = info.always ? "Always installed"
          : id in planned.needed ? `Needed by ${planned.needed[id].join(", ")}` : "";
        row.classList.toggle("adding", on && !installed);
        row.classList.toggle("removing", !on && installed);
      }
      const parts = [];
      if (planned.add.length) {
        const mb = planned.add.reduce((sum, id) => {
          const app = store.groups.flatMap(g => g.apps).find(a => a.id === id);
          return sum + (app.cost ? app.cost[0] : 0);
        }, 0);
        parts.push(`Adds ${names(planned.add)} (about ${size(mb)} to download).`);
      }
      if (planned.remove.length) parts.push(`Removes ${names(planned.remove)}.`);
      planText.textContent = parts.join(" ");
      change.hidden = parts.length === 0;
    });
}

applyButton.addEventListener("click", () => {
  error.hidden = true;
  done.hidden = true;
  if (!password.value) {
    error.textContent = "Type your password first.";
    error.hidden = false;
    return;
  }
  setBusy(true);
  // The new apps get this password, so check it's really the owner's before using it.
  checkPassword(password.value)
    .then(() => {
      showLog();
      planText.textContent = "Changing your apps. This can take a while...";
      return cockpit.spawn(["/usr/bin/sudo", "-n", catalog, "apps"], { err: "out" })
        .input(password.value + "\n" + [...wanted].join(" ") + "\n")
        .stream(append)
        .then(() => {
          password.value = "";
          done.textContent = "Done. Your apps are on the dashboard.";
          done.hidden = false;
          setBusy(false);
          loadApps();
          loadRemote();
          loadAlerts();
        })
        .catch(() => {
          setBusy(false);
          error.textContent = "That didn't finish. The details are below; Apply changes tries again.";
          error.hidden = false;
        });
    }, () => {
      setBusy(false);
      error.textContent = "That password isn't right.";
      error.hidden = false;
    });
});

// Dashboard look: the choices live in /etc/homeserver/dashboard.json (readable by everyone); saving goes
// through catalog.sh look, which writes the Homepage settings.
const COLORS = ["slate", "gray", "zinc", "neutral", "stone", "red", "orange", "amber", "yellow", "lime", "green",
  "emerald", "teal", "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose"];
const lookTitle = document.getElementById("look-title");
const lookTheme = document.getElementById("look-theme");
const lookColor = document.getElementById("look-color");
const lookPicture = document.getElementById("look-picture");
const lookPictures = document.getElementById("look-pictures");
const lookStatus = document.getElementById("look-status");
const BACKGROUNDS = "/var/lib/homeserver/catalog/backgrounds";
for (const c of COLORS) lookColor.append(new Option(c[0].toUpperCase() + c.slice(1), c));
// What Save sends as "background": keep, remove or builtin:<name>; a file picked below replaces it.
let lookChoice = "keep";

function pictureTile(label, choice, path) {
  const tile = document.createElement("button");
  tile.type = "button";
  tile.className = "picture";
  tile.dataset.choice = choice;
  const thumb = document.createElement(path ? "img" : "span");
  thumb.className = path ? "" : "none";
  if (path) {
    thumb.alt = "";
    cockpit.file(path, { binary: true }).read()
      .then(data => { thumb.src = URL.createObjectURL(new Blob([data], { type: "image/jpeg" })); })
      .catch(() => {});
  } else {
    thumb.textContent = "No picture";
  }
  tile.append(thumb, label);
  tile.addEventListener("click", () => { lookPicture.value = ""; choosePicture(choice); });
  lookPictures.append(tile);
}

function choosePicture(choice) {
  lookChoice = choice;
  for (const tile of lookPictures.children) tile.classList.toggle("chosen", tile.dataset.choice === choice);
}

lookPicture.addEventListener("change", () => choosePicture(lookPicture.files.length ? "file" : "keep"));

function loadLook() {
  cockpit.file("/etc/homeserver/dashboard.json", { syntax: JSON }).read()
    .then(async saved => {
      const look = { title: "Home Server", theme: "light", color: "stone", background: "", ...(saved || {}) };
      lookTitle.value = look.title;
      lookTheme.value = look.theme;
      lookColor.value = look.color;
      const names = (await cockpit.spawn(["/usr/bin/ls", BACKGROUNDS]).catch(() => ""))
        .split("\n").filter(n => n.endsWith(".jpg")).map(n => n.slice(0, -4));
      lookPictures.replaceChildren();
      pictureTile("None", "remove");
      for (const n of names) pictureTile(n[0].toUpperCase() + n.slice(1), "builtin:" + n, `${BACKGROUNDS}/${n}.jpg`);
      if (look.background && !look.background.startsWith("builtin-"))
        pictureTile("Your picture", "keep", "/srv/appdata/homepage/images/" + look.background);
      const builtin = look.background.match(/^builtin-(.+)\.jpg$/);
      choosePicture(!look.background ? "remove" : builtin ? "builtin:" + builtin[1] : "keep");
      lookChoice = "keep";
    })
    .catch(() => {});
}

function pictureData(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",", 2)[1]);
    reader.onerror = () => reject(new Error("That picture couldn't be read"));
    reader.readAsDataURL(file);
  });
}

document.getElementById("look-save").addEventListener("click", async () => {
  const save = document.getElementById("look-save");
  save.disabled = true;
  lookStatus.hidden = false;
  lookStatus.className = "status";
  lookStatus.textContent = "Saving...";
  try {
    const background = lookChoice === "file" ? await pictureData(lookPicture.files[0]) : lookChoice;
    const out = await cockpit.spawn(["/usr/bin/sudo", "-n", catalog, "look"], { err: "message" })
      .input(JSON.stringify({ title: lookTitle.value, theme: lookTheme.value, color: lookColor.value, background }));
    lookStatus.textContent = out.trim() || "Saved.";
    lookPicture.value = "";
    loadLook();
  } catch (e) {
    lookStatus.className = "error";
    lookStatus.textContent = e.message || String(e);
  }
  save.disabled = false;
});

// Remote access: shown when Tailscale is installed. Until it's connected, shows the login link
// and checks again every few seconds.
const remote = document.getElementById("remote");
const remoteText = document.getElementById("remote-text");
const remoteUrl = document.getElementById("remote-url");
const remoteError = document.getElementById("remote-error");
let remoteTimer = null;

function showRemote(info) {
  remote.hidden = info.state === "off";
  const login = info.state === "NeedsLogin" && info.login;
  document.getElementById("remote-link").hidden = !login;
  document.getElementById("remote-actions").hidden = info.state !== "Running";
  if (info.state === "Running") {
    const ip = info.ips.find(a => !a.includes(":")) || info.ips[0] || "";
    const name = info.name.split(".")[0];
    remoteText.textContent = `Connected to Tailscale as ${info.name}. On a phone or computer with the Tailscale ` +
      `app, signed in to the same account, open http://${name}/ (or http://${ip}/) from anywhere.`;
  } else if (login) {
    remoteText.textContent = "To use your apps away from home, connect this server to your Tailscale account: " +
      "open this link on any phone or computer, sign in (or make a free account) and click Connect. " +
      "Then install the Tailscale app on your phone and sign in with the same account.";
    remoteUrl.href = remoteUrl.textContent = info.login;
  } else {
    remoteText.textContent = "Tailscale is starting...";
  }
  clearTimeout(remoteTimer);
  if (info.state !== "Running" && info.state !== "off") remoteTimer = setTimeout(loadRemote, 5000);
}

function loadRemote() {
  cockpit.spawn(["/usr/bin/sudo", "-n", catalog, "remote", "status"], { err: "message" })
    .then(out => showRemote(JSON.parse(out)))
    .catch(() => { remote.hidden = true; });
}

document.getElementById("remote-logout").addEventListener("click", () => {
  if (!window.confirm("Disconnect this server from Tailscale? Your apps can't be reached from outside the home until you connect it again.")) return;
  remoteError.hidden = true;
  cockpit.spawn(["/usr/bin/sudo", "-n", catalog, "remote", "logout"], { err: "message" })
    .then(() => setTimeout(loadRemote, 3000))
    .catch(e => { remoteError.hidden = false; remoteError.textContent = e.message || String(e); });
});

// Alerts: shown when Alertmanager is installed. The webhook link is a password, so the page only learns
// whether one is saved, never the link itself.
const alerts = document.getElementById("alerts");
const alertsUrl = document.getElementById("alerts-url");
const alertsMessage = document.getElementById("alerts-message");

function loadAlerts() {
  cockpit.spawn(["/usr/bin/sudo", "-n", catalog, "alerts", "status"], { err: "message" })
    .then(out => {
      const s = JSON.parse(out);
      alerts.hidden = !s.installed;
      document.getElementById("alerts-status").textContent = s.discord
        ? "Alerts go to Discord. Paste a new link to change the channel."
        : "Alerts aren't sent anywhere yet.";
      document.getElementById("alerts-actions").hidden = !s.discord;
    })
    .catch(() => { alerts.hidden = true; });
}

function alertsCommand(action, input) {
  alertsMessage.hidden = false;
  alertsMessage.className = "status";
  alertsMessage.textContent = action === "test" ? "Sending..." : "Saving...";
  alerts.querySelectorAll("button").forEach(b => { b.disabled = true; });
  return cockpit.spawn(["/usr/bin/sudo", "-n", catalog, "alerts", action], { err: "message" }).input(input)
    .then(out => { alertsMessage.textContent = out.trim(); alertsUrl.value = ""; })
    .catch(e => { alertsMessage.className = "error"; alertsMessage.textContent = e.message || String(e); })
    .finally(() => { alerts.querySelectorAll("button").forEach(b => { b.disabled = false; }); loadAlerts(); });
}

document.getElementById("alerts-save").addEventListener("click", () => {
  if (!alertsUrl.value.trim()) {
    alertsMessage.hidden = false;
    alertsMessage.className = "error";
    alertsMessage.textContent = "Paste the webhook link first.";
    return;
  }
  alertsCommand("set", alertsUrl.value.trim() + "\n");
});
document.getElementById("alerts-test").addEventListener("click", () => alertsCommand("test", ""));
document.getElementById("alerts-stop").addEventListener("click", () => {
  if (window.confirm("Stop sending alerts to Discord?")) alertsCommand("set", "\n");
});

check();
loadApps();
loadLook();
loadRemote();
loadAlerts();
