/*
  Submission handling for the two unauthenticated public forms.

  Improvements on the previous implementation:
  - The request type comes from a data attribute, not the form's index in the
    DOM. Reordering the forms used to silently mislabel every submission.
  - Errors and successes are shown inline instead of in an alert() box.
  - The submit button is disabled while in flight, so a slow connection cannot
    produce duplicate records.
  - Firebase is imported dynamically, so it is only fetched when a visitor
    actually submits something.
*/

type Status = 'idle' | 'sending' | 'sent' | 'error';

function setStatus(form: HTMLFormElement, status: Status, message = '') {
  const box = form.querySelector<HTMLElement>('[data-form-status]');
  const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');

  if (button) {
    button.disabled = status === 'sending' || status === 'sent';
    if (status === 'sending') button.dataset.label ??= button.textContent ?? '';
    if (status === 'sending') button.textContent = 'Sending…';
    else if (button.dataset.label) {
      button.textContent = button.dataset.label;
      delete button.dataset.label;
    }
  }

  if (!box) return;
  box.hidden = status === 'idle';
  box.dataset.tone = status === 'error' ? 'error' : 'success';
  box.textContent = message;
}

async function submit(collectionName: string, payload: Record<string, unknown>) {
  const [{ db }, { collection, addDoc, serverTimestamp }] = await Promise.all([
    import('./firebase'),
    import('firebase/firestore'),
  ]);
  await addDoc(collection(db(), collectionName), {
    ...payload,
    submittedAt: serverTimestamp(),
  });
}

/*
  The single support form (pages/support.astro). The visitor picks a topic with
  the requestType radios; only that topic's fieldset is enabled, so FormData
  carries exactly the fields the old per-topic forms sent. On success the form
  is swapped for a thank-you panel ([data-done]) that can reset back to it.
*/
export function wireSupportForm(form: HTMLFormElement, opts: { onReset?: () => void } = {}) {
  const done = form.parentElement?.querySelector<HTMLElement>('[data-done]');

  form.addEventListener('submit', async (event) => {
    event.preventDefault();

    const type = form.querySelector<HTMLInputElement>('input[name="requestType"]:checked')?.value;
    if (!type) {
      setStatus(form, 'error', 'Please choose what you need help with first.');
      form.querySelector<HTMLInputElement>('input[name="requestType"]')?.focus();
      return;
    }
    if (!form.reportValidity()) return;

    const data = Object.fromEntries(new FormData(form).entries());
    delete data.requestType;
    setStatus(form, 'sending');

    try {
      // An emergency is stored as an immediate "Other Services" request
      // flagged emergency, so it passes the existing database rules; the
      // notification function sends it to the executives as an emergency.
      const emergency = type === 'Emergency';
      await submit('helpRequests', {
        ...data,
        ...(emergency ? { emergency: 'Yes', urgency: 'Immediate' } : {}),
        requestType: emergency ? 'Other Services' : type,
        status: 'pending',
      });
      setStatus(form, 'idle');
      if (done) {
        const typeLabel = type === 'Other Services' ? 'request' : `${type.toLowerCase()} request`;
        done.querySelector('[data-done-type]')!.textContent = typeLabel;
        done.querySelector('[data-done-email]')!.textContent = String(data.email ?? 'your inbox');
        form.hidden = true;
        done.hidden = false;
        done.scrollIntoView({ behavior: 'smooth', block: 'center' });
        done.focus({ preventScroll: true });
      } else {
        setStatus(form, 'sent', 'Thank you. Your request has been received and a member of the committee will be in touch.');
      }
      form.reset();
    } catch (error) {
      console.error('Help request failed', error);
      setStatus(form, 'error', 'Sorry — that did not send. Please try again, or email info@vmsna.org directly.');
    }
  });

  done?.querySelector('[data-again]')?.addEventListener('click', () => {
    done.hidden = true;
    form.hidden = false;
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (button) button.disabled = false;
    opts.onReset?.();
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    form.querySelector<HTMLInputElement>('input[name="requestType"]')?.focus({ preventScroll: true });
  });
}

export function wireContactForm() {
  const form = document.querySelector<HTMLFormElement>('form[data-contact-form]');
  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;

    const data = Object.fromEntries(new FormData(form).entries());
    setStatus(form, 'sending');

    try {
      await submit('contactMessages', { ...data, status: 'unread' });
      setStatus(form, 'sent', 'Thank you. We usually reply within 24 to 48 hours.');
      form.reset();
    } catch (error) {
      console.error('Contact message failed', error);
      setStatus(
        form,
        'error',
        'Sorry — that did not send. Please try again, or email info@vmsna.org directly.',
      );
    }
  });
}
