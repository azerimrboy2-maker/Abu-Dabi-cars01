const loginView = document.querySelector("#login-view");
const adminShell = document.querySelector("#admin-shell");
const loginForm = document.querySelector("#login-form");
const loginMessage = document.querySelector("#login-message");
const dashboardMessage = document.querySelector("#dashboard-message");
const editorMessage = document.querySelector("#editor-message");
const contactMessage = document.querySelector("#contact-message");
const editor = document.querySelector("#car-editor");
const carForm = document.querySelector("#car-form");
const contactForm = document.querySelector("#contact-form");
const photoInput = document.querySelector("#photo-input");
const photoList = document.querySelector("#photo-list");
const carGrid = document.querySelector("#admin-car-grid");
const inventoryEmpty = document.querySelector("#inventory-empty");
const recentList = document.querySelector("#recent-list");
const recentEmpty = document.querySelector("#recent-empty");
const inquiryList = document.querySelector("#admin-inquiries");
const inquiriesEmpty = document.querySelector("#inquiries-empty");
const searchInput = document.querySelector("#admin-search");
const statusFilter = document.querySelector("#status-filter");
const saveCarButton = document.querySelector("#save-car-button");
const toast = document.querySelector("#toast");
const priceInput = carForm.elements.namedItem("price");
const priceEquivalent = document.querySelector("#price-equivalent");

let csrfToken = "";
let inventory = [];
let recentCars = [];
let inquiries = [];
let editingCar = null;
let keptImages = [];
let selectedPhotos = [];
let photoPreviewUrls = [];
let toastTimer;

const t = (...args) => window.adminLocale.t(...args);
const AED_PER_USD = 3.6725;
const AZN_PER_USD = 1.7;
const formatCurrencyAmount = (value) => new Intl.NumberFormat(window.adminLocale.localeTag, { maximumFractionDigits: 0 }).format(value);
const dualPriceFromUsd = (usd) => `$ ${formatCurrencyAmount(usd)} · ₼ ${formatCurrencyAmount(usd * AZN_PER_USD)}`;
const escapeHTML = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[character]);
const priceText = (aed) => dualPriceFromUsd(aed / AED_PER_USD);
const bodyTypeKeys = {
  SUV: "body-suv", Coupe: "body-coupe", Sedan: "body-sedan", Convertible: "body-convertible",
  Hatchback: "body-hatchback", Pickup: "body-pickup", Wagon: "body-wagon", Van: "body-van", Other: "body-other"
};
const localizedBody = (body) => bodyTypeKeys[body] ? t(bodyTypeKeys[body]) : body;

function localizeError(message) {
  const keys = {
    "Username or password is incorrect.": "incorrect-credentials",
    "Too many sign-in attempts. Please wait 15 minutes and try again.": "rate-limited",
    "Please sign in to continue.": "login-expired",
    "Your session has expired. Refresh the page and sign in again.": "csrf-expired",
    "Upload at least one car photo.": "upload-at-least-one",
    "Keep or upload at least one car photo.": "upload-at-least-one",
    "A car can have no more than 50 photos.": "maximum-photos",
    "One of the uploaded files is not a valid JPEG, PNG, or WebP image.": "invalid-photo",
    "Upload JPEG, PNG, or WebP photos only.": "invalid-photo-type",
    "Each photo must be 8 MB or smaller.": "photo-too-large",
    "Contact settings are invalid.": "invalid-contact",
    "Choose a valid inquiry status.": "invalid-inquiry-status",
    "Inquiry not found.": "inquiry-not-found",
    "Too many inquiries. Please try again later.": "inquiry-rate-limit"
  };
  return keys[message] ? t(keys[message]) : t("fallback-error");
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const method = (options.method || "GET").toUpperCase();
  if (options.body instanceof FormData) {
    headers.set("X-CSRF-Token", csrfToken);
  } else if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    headers.set("X-CSRF-Token", csrfToken);
  } else if (!["GET", "HEAD"].includes(method)) {
    headers.set("X-CSRF-Token", csrfToken);
  }
  let response;
  try {
    response = await fetch(path, { ...options, headers, credentials: "same-origin", cache: "no-store" });
  } catch {
    throw new Error(t("connection-error"));
  }
  if (response.status === 204) return null;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && path !== "/api/admin/login" && !adminShell.hidden) {
      csrfToken = "";
      showLogin(t("login-expired"));
    }
    throw new Error(localizeError(result.error || ""));
  }
  return result;
}

function showLogin(message = "") {
  adminShell.hidden = true;
  loginView.hidden = false;
  loginMessage.textContent = message;
  loginMessage.hidden = !message;
  document.querySelector("#login-username").focus();
}

function showDashboard() {
  loginView.hidden = true;
  adminShell.hidden = false;
  switchView("dashboard");
}

function showToast(message, isError = false) {
  window.clearTimeout(toastTimer);
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.hidden = !message;
  if (message) toastTimer = window.setTimeout(() => { toast.hidden = true; }, 4200);
}

function switchView(name) {
  document.querySelectorAll(".admin-view").forEach((view) => {
    view.hidden = view.id !== `view-${name}`;
  });
  document.querySelectorAll(".side-link[data-view]").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === name);
  });
  const key = name === "contacts" ? "nav-contacts" : name === "inventory" ? "nav-inventory"
    : name === "inquiries" ? "nav-inquiries" : "nav-dashboard";
  document.querySelector("#current-section").textContent = t(key);
  if (name === "inquiries") loadInquiries().catch((error) => showToast(error.message, true));
}

function statusOf(car) {
  if (car.sold) return "sold";
  if (!car.available) return "hidden";
  return "available";
}

function statusText(status) {
  return t(status === "available" ? "status-available" : status === "sold" ? "status-sold" : "status-hidden");
}

function statusPayload(status) {
  return {
    available: status === "available",
    sold: status === "sold"
  };
}

async function refreshInventory() {
  const [cars, dashboard] = await Promise.all([
    api("/api/admin/cars"),
    api("/api/admin/dashboard")
  ]);
  inventory = cars;
  recentCars = dashboard.recentCars;
  document.querySelector("#total-count").textContent = new Intl.NumberFormat(window.adminLocale.localeTag).format(dashboard.total);
  document.querySelector("#available-count").textContent = new Intl.NumberFormat(window.adminLocale.localeTag).format(dashboard.available);
  document.querySelector("#sold-count").textContent = new Intl.NumberFormat(window.adminLocale.localeTag).format(dashboard.sold);
  renderInventory();
  renderRecent();
}

function carCard(car) {
  const title = `${car.year} ${car.make} ${car.model}`;
  const status = statusOf(car);
  const nextStatus = status === "sold" ? "available" : "sold";
  const nextAction = nextStatus === "sold" ? "mark-sold" : "mark-available";
  const image = car.image || car.images[0] || "";
  return `
    <article class="car-card">
      <div class="car-image-wrap">
        <img src="${escapeHTML(image)}" alt="${escapeHTML(title)}" loading="lazy">
        <span class="status-badge ${status}">${escapeHTML(statusText(status))}</span>
        <span class="image-count">${car.images.length} ${escapeHTML(t(car.images.length === 1 ? "photo" : "photos"))}</span>
      </div>
      <div class="car-card-body">
        <div class="car-heading"><div><p>${escapeHTML(car.make)} · ${car.year}</p><h3>${escapeHTML(car.model)}</h3></div><strong>${priceText(car.price)}</strong></div>
        <div class="car-meta"><span>${new Intl.NumberFormat(window.adminLocale.localeTag).format(car.mileage)} ${escapeHTML(t("unit-km"))}</span><span>${escapeHTML(localizedBody(car.body))}</span>${car.horsepower ? `<span>${car.horsepower} ${escapeHTML(t("horsepower-short"))}</span>` : ""}</div>
        <div class="car-actions">
          <button type="button" data-action="edit" data-car-id="${escapeHTML(car.id)}">${escapeHTML(t("edit-car"))}</button>
          <button type="button" data-action="status" data-car-id="${escapeHTML(car.id)}">${escapeHTML(t(nextAction))}</button>
          <button type="button" data-action="delete" data-car-id="${escapeHTML(car.id)}" class="delete-action">${escapeHTML(t("delete-car"))}</button>
        </div>
      </div>
    </article>`;
}

function renderInventory() {
  const query = searchInput.value.trim().toLocaleLowerCase();
  const filter = statusFilter.value;
  const filtered = inventory.filter((car) => {
    const text = `${car.make} ${car.model} ${car.year} ${car.body}`.toLocaleLowerCase();
    return text.includes(query) && (!filter || statusOf(car) === filter);
  });
  carGrid.innerHTML = filtered.map(carCard).join("");
  carGrid.hidden = filtered.length === 0;
  inventoryEmpty.hidden = filtered.length !== 0;
}

function renderRecent() {
  recentList.innerHTML = recentCars.map((car) => {
    const title = `${car.year} ${car.make} ${car.model}`;
    const date = car.createdAt
      ? new Intl.DateTimeFormat(window.adminLocale.localeTag, { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(car.createdAt))
      : "";
    return `<button class="recent-item" type="button" data-edit-recent="${escapeHTML(car.id)}">
      <img src="${escapeHTML(car.image)}" alt="">
      <span class="recent-name"><strong>${escapeHTML(title)}</strong><small>${escapeHTML(t("added-on", { date }))}</small></span>
      <span class="recent-status ${statusOf(car)}">${escapeHTML(statusText(statusOf(car)))}</span><span class="recent-arrow" aria-hidden="true">→</span>
    </button>`;
  }).join("");
  recentEmpty.hidden = recentCars.length !== 0;
}

function renderInquiries() {
  inquiryList.innerHTML = inquiries.map((inquiry) => {
    const date = new Intl.DateTimeFormat(window.adminLocale.localeTag, {
      dateStyle: "medium", timeStyle: "short"
    }).format(new Date(inquiry.createdAt));
    return `<article class="inquiry-card">
      <div class="inquiry-heading">
        <div><p class="inquiry-date">${escapeHTML(date)}</p><h2>${escapeHTML(inquiry.name)}</h2></div>
        <label><span class="sr-only">${escapeHTML(t("inquiry-status"))}</span>
          <select data-inquiry-status="${escapeHTML(inquiry.id)}">
            <option value="new"${inquiry.status === "new" ? " selected" : ""}>${escapeHTML(t("inquiry-new"))}</option>
            <option value="contacted"${inquiry.status === "contacted" ? " selected" : ""}>${escapeHTML(t("inquiry-contacted"))}</option>
            <option value="closed"${inquiry.status === "closed" ? " selected" : ""}>${escapeHTML(t("inquiry-closed"))}</option>
          </select>
        </label>
      </div>
      <div class="inquiry-contacts"><a href="tel:${escapeHTML(inquiry.phone)}">${escapeHTML(inquiry.phone)}</a>${inquiry.email ? `<a href="mailto:${escapeHTML(inquiry.email)}">${escapeHTML(inquiry.email)}</a>` : ""}</div>
      ${inquiry.carTitle ? `<p class="inquiry-car">${escapeHTML(t("inquiry-vehicle"))}: <strong>${escapeHTML(inquiry.carTitle)}</strong></p>` : ""}
      ${inquiry.message ? `<p class="inquiry-body">${escapeHTML(inquiry.message)}</p>` : ""}
      <button class="delete-action inquiry-delete" type="button" data-delete-inquiry="${escapeHTML(inquiry.id)}">${escapeHTML(t("delete-inquiry"))}</button>
    </article>`;
  }).join("");
  inquiriesEmpty.hidden = inquiries.length !== 0;
  inquiryList.hidden = inquiries.length === 0;
}

async function loadInquiries() {
  inquiries = await api("/api/admin/inquiries");
  renderInquiries();
}

function setField(name, value) {
  carForm.elements.namedItem(name).value = value ?? "";
}

function openEditor(car = null) {
  editingCar = car;
  keptImages = car ? [...car.images] : [];
  selectedPhotos = [];
  carForm.reset();
  editorMessage.hidden = true;
  editorMessage.textContent = "";
  const currentYear = new Date().getFullYear();
  carForm.elements.namedItem("year").max = currentYear + 1;
  carForm.elements.namedItem("year").value = car ? car.year : currentYear;
  carForm.elements.namedItem("status").value = car ? statusOf(car) : "available";
  carForm.elements.namedItem("featured").checked = car ? car.featured : false;
  if (car) {
    for (const field of ["make", "model", "mileage", "horsepower", "acceleration", "cityConsumption", "highwayConsumption", "engine", "body", "fuel", "transmission", "color", "label", "description", "videoUrl"]) {
      setField(field, car[field]);
    }
    setField("price", (car.price / AED_PER_USD).toFixed(4));
  }
  renderPriceEquivalent();
  document.querySelector("#editor-title").textContent = t(car ? "edit-car-title" : "add-car-title");
  renderPhotoList();
  editor.showModal();
}

function renderPhotoList() {
  photoPreviewUrls.forEach((url) => URL.revokeObjectURL(url));
  photoPreviewUrls = [];
  const existing = editingCar ? editingCar.images.map((image, index) => {
    const kept = keptImages.includes(image);
    return `<div class="photo-chip${kept ? "" : " removed"}">
      <img src="${escapeHTML(image)}" alt="${escapeHTML(t("existing-photo", { count: index + 1 }))}">
      ${kept ? "" : `<span class="photo-removed">${escapeHTML(t("removed"))}</span>`}
      <button type="button" data-toggle-image="${index}" aria-label="${escapeHTML(t(kept ? "remove-photo" : "keep-photo", { count: index + 1 }))}">${kept ? "×" : "+"}</button>
    </div>`;
  }).join("") : "";
  const added = selectedPhotos.map((file, index) => {
    const preview = URL.createObjectURL(file);
    photoPreviewUrls.push(preview);
    return `<div class="photo-chip"><img src="${preview}" alt="${escapeHTML(file.name)}"><button type="button" data-remove-new="${index}" aria-label="${escapeHTML(t("remove-upload", { name: file.name }))}">×</button></div>`;
  }).join("");
  photoList.innerHTML = existing + added;
}

function syncPhotoInput() {
  const transfer = new DataTransfer();
  selectedPhotos.forEach((file) => transfer.items.add(file));
  photoInput.files = transfer.files;
}

function readCarForm() {
  const value = (name) => carForm.elements.namedItem(name).value.trim();
  const horsepower = value("horsepower");
  const optionalNumber = (name) => value(name) ? Number(value(name)) : null;
  const status = value("status");
  return {
    make: value("make"),
    model: value("model"),
    year: Number(value("year")),
    price: Number(value("price")) * AED_PER_USD,
    mileage: Number(value("mileage")),
    horsepower: horsepower ? Number(horsepower) : null,
    acceleration: optionalNumber("acceleration"),
    cityConsumption: optionalNumber("cityConsumption"),
    highwayConsumption: optionalNumber("highwayConsumption"),
    engine: value("engine"),
    body: value("body"),
    fuel: value("fuel"),
    transmission: value("transmission"),
    color: value("color"),
    label: value("label"),
    description: value("description"),
    videoUrl: value("videoUrl"),
    featured: carForm.elements.namedItem("featured").checked,
    ...statusPayload(status)
  };
}

function renderPriceEquivalent() {
  const raw = priceInput.value.trim();
  const usd = Number(priceInput.value);
  priceEquivalent.textContent = raw && Number.isFinite(usd) && usd >= 0
    ? t("price-equivalent-preview", { price: dualPriceFromUsd(usd) })
    : "";
}

async function saveCar(event) {
  event.preventDefault();
  editorMessage.hidden = true;
  if (!carForm.reportValidity()) return;
  if (keptImages.length + selectedPhotos.length < 1) {
    editorMessage.textContent = t("upload-at-least-one");
    editorMessage.hidden = false;
    return;
  }
  if (keptImages.length + selectedPhotos.length > 50) {
    editorMessage.textContent = t("maximum-photos");
    editorMessage.hidden = false;
    return;
  }
  const formData = new FormData();
  formData.append("car", JSON.stringify(readCarForm()));
  formData.append("existingImages", JSON.stringify(keptImages));
  selectedPhotos.forEach((file) => formData.append("photos", file));
  const wasEditing = Boolean(editingCar);
  saveCarButton.disabled = true;
  try {
    const endpoint = wasEditing ? `/api/admin/cars/${encodeURIComponent(editingCar.id)}` : "/api/admin/cars";
    await api(endpoint, { method: wasEditing ? "PATCH" : "POST", body: formData });
    editor.close();
    await refreshInventory();
    showToast(t(wasEditing ? "saved-edit" : "saved-new"));
  } catch (error) {
    editorMessage.textContent = error.message;
    editorMessage.hidden = false;
  } finally {
    saveCarButton.disabled = false;
  }
}

async function quickStatusChange(car, status) {
  const formData = new FormData();
  formData.append("car", JSON.stringify({ ...car, ...statusPayload(status) }));
  formData.append("existingImages", JSON.stringify(car.images));
  await api(`/api/admin/cars/${encodeURIComponent(car.id)}`, { method: "PATCH", body: formData });
  await refreshInventory();
  showToast(t(status === "sold" ? "marked-sold" : "marked-available"));
}

async function handleGridAction(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const car = inventory.find((item) => item.id === button.dataset.carId);
  if (!car) return;
  button.disabled = true;
  try {
    if (button.dataset.action === "edit") {
      openEditor(car);
      return;
    }
    if (button.dataset.action === "status") {
      const nextStatus = statusOf(car) === "sold" ? "available" : "sold";
      await quickStatusChange(car, nextStatus);
      return;
    }
    if (button.dataset.action === "delete") {
      const confirmed = window.confirm(t("delete-confirm", { car: `${car.year} ${car.make} ${car.model}` }));
      if (!confirmed) return;
      await api(`/api/admin/cars/${encodeURIComponent(car.id)}`, { method: "DELETE" });
      await refreshInventory();
      showToast(t("deleted-car"));
    }
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function loadContactSettings() {
  const settings = await api("/api/admin/contact");
  for (const field of ["phone1", "phone2", "whatsapp", "gmail", "instagramUrl", "facebookUrl", "address", "workingHours", "mapUrl", "financeAnnualRate", "financeMaxTermMonths", "financeMinDownPaymentPercent"]) {
    contactForm.elements.namedItem(field).value = settings[field] ?? "";
  }
}

async function saveContactSettings(event) {
  event.preventDefault();
  contactMessage.hidden = true;
  if (!contactForm.reportValidity()) return;
  const button = document.querySelector("#save-contact-button");
  button.disabled = true;
  const settings = Object.fromEntries(new FormData(contactForm).entries());
  try {
    await api("/api/admin/contact", { method: "PUT", body: JSON.stringify(settings) });
    contactMessage.textContent = t("contact-saved");
    contactMessage.classList.remove("error");
    contactMessage.hidden = false;
    showToast(t("contact-saved"));
  } catch (error) {
    contactMessage.textContent = error.message;
    contactMessage.classList.add("error");
    contactMessage.hidden = false;
  } finally {
    button.disabled = false;
  }
}

async function signIn(event) {
  event.preventDefault();
  loginMessage.hidden = true;
  const button = loginForm.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const result = await api("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({
        username: loginForm.elements.username.value,
        password: loginForm.elements.password.value
      })
    });
    csrfToken = result.csrfToken;
    loginForm.reset();
    showDashboard();
    try {
      await refreshInventory();
    } catch (error) {
      showToast(error.message, true);
    }
    try {
      await loadContactSettings();
    } catch (error) {
      showToast(error.message, true);
    }
  } catch (error) {
    loginMessage.textContent = error.message;
    loginMessage.hidden = false;
  } finally {
    button.disabled = false;
  }
}

async function signOut() {
  try {
    await api("/api/admin/logout", { method: "POST" });
    csrfToken = "";
    inventory = [];
    showLogin();
  } catch (error) {
    showToast(error.message, true);
  }
}

async function initialize() {
  try {
    const session = await api("/api/admin/session");
    if (!session.authenticated) {
      showLogin();
      return;
    }
    csrfToken = session.csrfToken;
    showDashboard();
    try {
      await refreshInventory();
    } catch (error) {
      showToast(error.message, true);
    }
    try {
      await loadContactSettings();
    } catch (error) {
      showToast(error.message, true);
    }
  } catch {
    showLogin(t("connection-error"));
  }
}

loginForm.addEventListener("submit", signIn);
document.querySelector("#logout-button").addEventListener("click", signOut);
document.querySelector("#mobile-logout-button").addEventListener("click", signOut);
document.querySelectorAll("[data-open-editor]").forEach((button) => button.addEventListener("click", () => openEditor()));
document.querySelectorAll(".side-link[data-view]").forEach((button) => button.addEventListener("click", () => switchView(button.dataset.view)));
document.querySelectorAll("[data-go-view]").forEach((button) => button.addEventListener("click", () => switchView(button.dataset.goView)));
document.querySelector("#editor-close").addEventListener("click", () => editor.close());
document.querySelector("#cancel-editor").addEventListener("click", () => editor.close());
carForm.addEventListener("submit", saveCar);
contactForm.addEventListener("submit", saveContactSettings);
carGrid.addEventListener("click", handleGridAction);
priceInput.addEventListener("input", renderPriceEquivalent);
inquiryList.addEventListener("change", async (event) => {
  const select = event.target.closest("[data-inquiry-status]");
  if (!select) return;
  select.disabled = true;
  try {
    await api(`/api/admin/inquiries/${encodeURIComponent(select.dataset.inquiryStatus)}`, {
      method: "PATCH", body: JSON.stringify({ status: select.value })
    });
    inquiries = inquiries.map((item) => item.id === select.dataset.inquiryStatus ? { ...item, status: select.value } : item);
    showToast(t("inquiry-updated"));
  } catch (error) {
    showToast(error.message, true);
    await loadInquiries();
  }
});
inquiryList.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-delete-inquiry]");
  if (!button) return;
  button.disabled = true;
  try {
    await api(`/api/admin/inquiries/${encodeURIComponent(button.dataset.deleteInquiry)}`, { method: "DELETE" });
    inquiries = inquiries.filter((item) => item.id !== button.dataset.deleteInquiry);
    renderInquiries();
    showToast(t("inquiry-deleted"));
  } catch (error) {
    showToast(error.message, true);
    button.disabled = false;
  }
});
recentList.addEventListener("click", (event) => {
  const item = event.target.closest("[data-edit-recent]");
  if (!item) return;
  const car = inventory.find((entry) => entry.id === item.dataset.editRecent);
  if (car) openEditor(car);
});
searchInput.addEventListener("input", renderInventory);
statusFilter.addEventListener("change", renderInventory);
photoInput.addEventListener("change", () => {
  selectedPhotos = [...photoInput.files];
  if (keptImages.length + selectedPhotos.length > 50) {
    selectedPhotos = selectedPhotos.slice(0, Math.max(0, 50 - keptImages.length));
    editorMessage.textContent = t("maximum-photos");
    editorMessage.hidden = false;
  }
  syncPhotoInput();
  renderPhotoList();
});
photoList.addEventListener("click", (event) => {
  const removeExisting = event.target.closest("[data-toggle-image]");
  if (removeExisting && editingCar) {
    const image = editingCar.images[Number(removeExisting.dataset.toggleImage)];
    keptImages = keptImages.includes(image) ? keptImages.filter((item) => item !== image) : [...keptImages, image];
    renderPhotoList();
    return;
  }
  const removeNew = event.target.closest("[data-remove-new]");
  if (removeNew) {
    selectedPhotos.splice(Number(removeNew.dataset.removeNew), 1);
    syncPhotoInput();
    renderPhotoList();
  }
});
function setLocalizedValidity(event) {
  const field = event.target;
  field.setCustomValidity("");
  if (field.validity.valueMissing) field.setCustomValidity(t("required-field"));
  else if (field.validity.typeMismatch) field.setCustomValidity(t("invalid-format"));
  else if (field.validity.rangeUnderflow || field.validity.rangeOverflow || field.validity.stepMismatch) {
    field.setCustomValidity(t("invalid-number"));
  }
}
[loginForm, carForm, contactForm].forEach((form) => {
  form.addEventListener("invalid", setLocalizedValidity, true);
  form.addEventListener("input", (event) => event.target.setCustomValidity(""));
});
editor.addEventListener("click", (event) => {
  if (event.target === editor) editor.close();
});
editor.addEventListener("close", () => {
  editingCar = null;
  selectedPhotos = [];
  photoPreviewUrls.forEach((url) => URL.revokeObjectURL(url));
  photoPreviewUrls = [];
  photoList.replaceChildren();
  photoInput.value = "";
});
window.addEventListener("admin-locale-change", () => {
  renderInventory();
  renderRecent();
  renderInquiries();
  renderPriceEquivalent();
  if (editor.open) renderPhotoList();
  document.querySelector("#current-section").textContent = t(
    document.querySelector(".side-link[data-view].active")?.dataset.view === "contacts" ? "nav-contacts"
    : document.querySelector(".side-link[data-view].active")?.dataset.view === "inventory" ? "nav-inventory"
      : document.querySelector(".side-link[data-view].active")?.dataset.view === "inquiries" ? "nav-inquiries" : "nav-dashboard"
  );
});

initialize();
