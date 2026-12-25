function currentReturnTo(): string {
  if (typeof window === "undefined") return "/";
  const location = window.location as Location & { pathname?: string; search?: string; hash?: string; href?: string };
  if (typeof location.pathname === "string" && typeof location.search === "string") {
    const hash = typeof location.hash === "string" ? location.hash : "";
    return `${location.pathname}${location.search}${hash}`;
  }
  if (typeof location.href === "string") {
    try {
      const url = new URL(location.href);
      return `${url.pathname}${url.search}${url.hash}`;
    } catch {
      return "/";
    }
  }
  return "/";
}

function localeReturnInput(form: HTMLFormElement): HTMLInputElement | null {
  const existing = form.querySelector<HTMLInputElement>('input[name="return_to"]');
  if (existing !== null) return existing;
  if (typeof document === "undefined" || typeof document.createElement !== "function") return null;
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "return_to";
  form.append(input);
  return input;
}

function syncLocaleReturnTo(form: HTMLFormElement): void {
  const input = localeReturnInput(form);
  if (input !== null) input.value = currentReturnTo();
}

function clearSubmitting(form: HTMLFormElement): void {
  delete form.dataset.submitting;
}

function submitLocaleForm(form: HTMLFormElement): void {
  if (form.dataset.submitting === "true") return;
  form.dataset.submitting = "true";
  syncLocaleReturnTo(form);
  if (typeof form.requestSubmit === "function") {
    try {
      form.requestSubmit();
      return;
    } catch {
      clearSubmitting(form);
      // Fall back to direct submission below.
    }
  }
  if (typeof form.submit === "function") {
    try {
      form.submit();
      return;
    } catch (error) {
      clearSubmitting(form);
      throw error;
    }
  }
  clearSubmitting(form);
}

function initLocaleForms(): void {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
  const forms = Array.from(document.querySelectorAll<HTMLFormElement>("[data-locale-form]"));
  if (forms.length === 0) return;
  for (const form of forms) {
    syncLocaleReturnTo(form);
    const select = form.querySelector<HTMLSelectElement>("[data-locale-select]");
    select?.addEventListener("change", () => {
      syncLocaleReturnTo(form);
      submitLocaleForm(form);
    });
    form.addEventListener("submit", () => {
      syncLocaleReturnTo(form);
      if (form.dataset.submitting === "true") return;
      form.dataset.submitting = "true";
    });
    form.addEventListener("invalid", () => {
      clearSubmitting(form);
    }, true);
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const resyncForms = (): void => {
      for (const form of forms) syncLocaleReturnTo(form);
    };
    window.addEventListener("pageshow", () => {
      for (const form of forms) delete form.dataset.submitting;
      resyncForms();
    });
    window.addEventListener("popstate", resyncForms);
  }
}

initLocaleForms();
