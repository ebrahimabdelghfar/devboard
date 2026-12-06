import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.4';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const main = document.getElementById('main');
const topbar = document.getElementById('topbar');
const dialog = document.getElementById('dialog');
const toasts = document.getElementById('toasts');

const STATES = [
  { id: 'new', name: 'New' },
  { id: 'active', name: 'Active' },
  { id: 'review', name: 'In review' },
  { id: 'done', name: 'Done' },
];
const TYPES = [{ id: 'story', name: 'Story' }, { id: 'task', name: 'Task' }, { id: 'bug', name: 'Bug' }];
const stateName = (id) => STATES.find((s) => s.id === id)?.name ?? id;
const typeName = (id) => TYPES.find((t) => t.id === id)?.name ?? id;

const state = { session: null, me: null, people: new Map(), projects: [] };
let sb = null;
let view = { actions: {}, forms: {}, changes: {}, cleanup: null };
let renderId = 0;

// ---------------------------------------------------------------- helpers

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nameOf = (id) => state.people.get(id)?.display_name || state.people.get(id)?.email || 'Someone';
const initials = (id) => nameOf(id).split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
const fmtDate = (d) => new Date(String(d).length === 10 ? d + 'T00:00' : d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const isoDay = (date) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00'); d.setDate(d.getDate() + n); return isoDay(d); };
const signupLink = () => location.origin + location.pathname + '#/signup';

function toast(msg, isError = false) {
  const el = document.createElement('div');
  el.className = 'toast' + (isError ? ' is-error' : '');
  el.textContent = msg;
  toasts.append(el);
  while (toasts.children.length > 2) toasts.firstElementChild.remove();
  setTimeout(() => el.remove(), isError ? 6000 : 3200);
}

// Turns a Supabase error into a sentence that says what to do.
function explain(error) {
  const msg = error?.message || String(error);
  if (error?.code === '42501' || /row-level security/i.test(msg)) return 'You do not have permission for that. Ask the admin to change your role.';
  if (/one_active_sprint/.test(msg)) return 'Another sprint is already active. Complete it before starting this one.';
  if (/projects_key_key/.test(msg)) return 'That project key is taken. Choose another.';
  if (/projects_key_check/.test(msg)) return 'Project keys are 2 to 10 capital letters or digits, starting with a letter.';
  if (/sprints_check|end_date/.test(msg)) return 'The end date must be on or after the start date.';
  if (/Failed to fetch|NetworkError/i.test(msg)) return 'Devboard cannot reach the server. Check your connection and try again.';
  return msg;
}

async function q(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data;
}

// Runs an async action with its button marked busy; reports failures as a toast.
async function busy(btn, fn) {
  if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
  try { return await fn(); }
  catch (e) { toast(explain(e), true); }
  finally { if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); } }
}

const skeleton = (rows = 5) => `<div class="wrap page" aria-busy="true" aria-label="Loading"><div class="skeleton" style="height:32px;width:14rem;margin-bottom:24px"></div>${'<div class="skeleton skeleton-row"></div>'.repeat(rows)}</div>`;

function errorView(e, retry = true) {
  return `<div class="wrap page"><div class="error-box" role="alert"><h2>This page did not load</h2><p>${esc(explain(e))}</p>${retry ? '<button class="btn" type="button" data-action="retry">Try again</button>' : ''}</div></div>`;
}

const boardSkeleton = () => `<div class="wrap page" aria-busy="true" aria-label="Loading the board"><div class="skeleton" style="height:32px;width:12rem;margin-bottom:40px"></div><div class="board">${'<div class="tray"><div class="tray__list"><div class="skeleton" style="height:96px"></div><div class="skeleton" style="height:96px"></div></div></div>'.repeat(4)}</div></div>`;

// Tags: "blocked", "block", "blocker" and "blocking" mark a card as blocked (shown in red).
const isBlockedTag = (t) => /^block(ed|er|ing)?$/i.test(t.trim());
const parseTags = (raw) => {
  const seen = new Set();
  return String(raw).split(',').map((t) => t.trim().slice(0, 30)).filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase())).slice(0, 10);
};
const tagsHtml = (tags = []) => tags.length ? `<span class="chips">${tags.map((t) => `<span class="chip${isBlockedTag(t) ? ' chip--blocked' : ''}">${esc(t)}</span>`).join('')}</span>` : '';

const avatar = (id) => `<span class="avatar" aria-hidden="true">${esc(initials(id))}</span>`;

// ---------------------------------------------------------------- data

async function loadPeople() {
  const rows = await q(sb.from('profiles').select('id, email, display_name, is_admin, created_at').order('display_name'));
  state.people = new Map(rows.map((p) => [p.id, p]));
}
async function loadProjects() {
  state.projects = await q(sb.from('projects').select('*').order('name'));
}
async function boot() {
  const uid = state.session.user.id;
  await Promise.all([loadPeople(), loadProjects()]);
  state.me = state.people.get(uid) || null;
  if (!state.me) throw new Error('Your profile is missing. Ask the admin to check that supabase/schema.sql ran before you signed up.');
}

async function loadProject(key) {
  const project = await q(sb.from('projects').select('*').eq('key', key).maybeSingle());
  if (!project) return null;
  const [members, sprints] = await Promise.all([
    q(sb.from('project_members').select('user_id, role, can_manage_sprints, added_at').eq('project_id', project.id)),
    q(sb.from('sprints').select('*').eq('project_id', project.id).order('start_date')),
  ]);
  if (members.some((m) => !state.people.has(m.user_id))) await loadPeople();
  members.sort((a, b) => nameOf(a.user_id).localeCompare(nameOf(b.user_id)));
  const mine = members.find((m) => m.user_id === state.session.user.id);
  const admin = !!state.me?.is_admin;
  project.members = members;
  project.sprints = sprints;
  project.can = {
    admin,
    leader: mine?.role === 'leader',
    sprints: admin || mine?.role === 'leader' || !!mine?.can_manage_sprints,
    remove: (item) => admin || mine?.role === 'leader' || item.created_by === state.session.user.id,
  };
  return project;
}

const sprintOrder = { active: 0, planned: 1, closed: 2 };
const sortedSprints = (p) => [...p.sprints].sort((a, b) => sprintOrder[a.state] - sprintOrder[b.state] || a.start_date.localeCompare(b.start_date));

// Live updates: any change to this project's work items re-runs `reload`.
// Filtered here, not with a server-side filter (unreliable on uuid columns); RLS already limits events to visible projects.
function watchItems(projectId, reload) {
  let t;
  const ch = sb.channel('items-' + projectId)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'work_items' }, (e) => {
      // An event can arrive without its record (e.g. before the socket has the user's token); refetching is always safe.
      const pid = e.new?.project_id;
      if (pid && pid !== projectId) return;
      clearTimeout(t); t = setTimeout(reload, 250);
    })
    .subscribe();
  return () => { clearTimeout(t); sb.removeChannel(ch); };
}

// ---------------------------------------------------------------- dialog

function openDialog(html, { onSubmit, onClick } = {}) {
  dialog.innerHTML = html;
  const form = dialog.querySelector('form');
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const firstBad = [...form.elements].find((el) => el.willValidate && !el.checkValidity());
    form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
    if (firstBad) { firstBad.setAttribute('aria-invalid', 'true'); firstBad.focus(); firstBad.reportValidity(); return; }
    const btn = e.submitter || form.querySelector('[type=submit]');
    const ok = await busy(btn, () => onSubmit(new FormData(form), form));
    if (ok !== false && ok !== undefined) dialog.close();
  });
  dialog.onclick = (e) => {
    if (e.target === dialog) return dialog.close();
    const el = e.target.closest('[data-close], [data-dlg]');
    if (!el) return;
    if (el.hasAttribute('data-close')) dialog.close();
    else onClick?.[el.dataset.dlg]?.(el);
  };
  dialog.showModal();
  (dialog.querySelector('[autofocus]') || dialog.querySelector('input, select, textarea'))?.focus();
}

function itemDialog(project, item, defaults, onSaved) {
  const isNew = !item;
  const it = item || { type: 'story', state: 'new', title: '', description: '', points: null, assignee_id: null, sprint_id: null, ...defaults };
  const sprintOpts = sortedSprints(project).filter((s) => s.state !== 'closed' || s.id === it.sprint_id);
  const html = `<form novalidate>
    <h2 id="dialog-title">${isNew ? 'New work item' : `<span class="wid">#${it.id}</span> ${esc(typeName(it.type))}`}</h2>
    ${isNew ? '' : `<p class="dialog__meta">Created ${esc(fmtDate(it.created_at))} by ${esc(nameOf(it.created_by))}${it.done_at ? `, done ${esc(fmtDate(it.done_at))} by ${esc(nameOf(it.done_by))}` : ''}</p>`}
    <label class="field"><span>Title</span><input class="input" name="title" required maxlength="200" value="${esc(it.title)}" autofocus></label>
    <div class="dialog__row">
      <label class="field"><span>Type</span><select class="select" name="type">${TYPES.map((t) => `<option value="${t.id}" ${t.id === it.type ? 'selected' : ''}>${t.name}</option>`).join('')}</select></label>
      <label class="field"><span>State</span><select class="select" name="state">${STATES.map((s) => `<option value="${s.id}" ${s.id === it.state ? 'selected' : ''}>${s.name}</option>`).join('')}</select></label>
    </div>
    <div class="dialog__row">
      <label class="field"><span>Assigned to</span><select class="select" name="assignee_id"><option value="">Unassigned</option>${project.members.map((m) => `<option value="${m.user_id}" ${m.user_id === it.assignee_id ? 'selected' : ''}>${esc(nameOf(m.user_id))}</option>`).join('')}</select></label>
      <label class="field"><span>Story points</span><input class="input" name="points" type="number" inputmode="numeric" min="0" max="100" value="${it.points ?? ''}"></label>
    </div>
    <label class="field"><span>Sprint</span><select class="select" name="sprint_id"><option value="">Backlog, no sprint</option>${sprintOpts.map((s) => `<option value="${s.id}" ${s.id === it.sprint_id ? 'selected' : ''}>${esc(s.name)}${s.state === 'active' ? ' (active)' : s.state === 'closed' ? ' (closed)' : ''}</option>`).join('')}</select></label>
    <label class="field"><span>Tags</span><input class="input" name="tags" maxlength="400" value="${esc((it.tags || []).join(', '))}" placeholder="frontend, blocked" aria-describedby="tags-help"><small class="help" id="tags-help">Separate tags with commas. A tag named blocked shows in red.</small></label>
    <label class="field"><span>Description</span><textarea class="textarea" name="description" rows="4" maxlength="5000">${esc(it.description)}</textarea></label>
    <div class="dialog__actions">
      <button class="btn btn--primary" type="submit">${isNew ? 'Create work item' : 'Save changes'}</button>
      <button class="btn btn--text" type="button" data-close>Cancel</button>
      <span class="spacer"></span>
      ${!isNew && project.can.remove(it) ? '<button class="btn btn--text btn--danger" type="button" data-dlg="delete">Delete</button>' : ''}
    </div>
  </form>`;
  openDialog(html, {
    onSubmit: async (fd) => {
      const row = {
        title: fd.get('title').trim(),
        type: fd.get('type'),
        state: fd.get('state'),
        assignee_id: fd.get('assignee_id') || null,
        points: fd.get('points') === '' ? null : Number(fd.get('points')),
        sprint_id: fd.get('sprint_id') || null,
        description: fd.get('description').trim(),
        tags: parseTags(fd.get('tags')),
      };
      if (isNew) {
        row.project_id = project.id;
        row.position = Date.now();
        const created = await q(sb.from('work_items').insert(row).select('id').single());
        toast(`Created #${created.id}.`);
      } else {
        if (row.state !== it.state) row.position = Date.now();
        await q(sb.from('work_items').update(row).eq('id', it.id));
        toast(`Saved #${it.id}.`);
      }
      onSaved();
      return true;
    },
    onClick: {
      delete: (btn) => {
        if (!confirm(`Delete #${it.id} "${it.title}"? This cannot be undone.`)) return;
        busy(btn, async () => {
          await q(sb.from('work_items').delete().eq('id', it.id));
          dialog.close();
          toast(`Deleted #${it.id}.`);
          onSaved();
        });
      },
    },
  });
}

// ---------------------------------------------------------------- light and dark

const sunSvg = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" class="icon-sun"><circle cx="12" cy="12" r="4.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
const moonSvg = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" class="icon-moon"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
const currentTheme = () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
const themeToggle = () => `<button class="theme-toggle" type="button" data-theme-toggle aria-label="${currentTheme() === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}">${sunSvg}${moonSvg}</button>`;

// Switches theme with a circular reveal from the button (View Transitions); instant where unsupported or motion is reduced.
function toggleTheme(btn) {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  const apply = () => {
    document.documentElement.dataset.theme = next;
    localStorage.setItem('devboard-theme', next);
    document.querySelectorAll('[data-theme-toggle]').forEach((b) => b.setAttribute('aria-label', next === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'));
  };
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return apply();
  const r = btn.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  document.startViewTransition(apply).ready.then(() => {
    document.documentElement.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: 550, easing: 'cubic-bezier(0.65, 0, 0.35, 1)', pseudoElement: '::view-transition-new(root)' },
    );
  });
}
document.addEventListener('click', (e) => { const b = e.target.closest('[data-theme-toggle]'); if (b) toggleTheme(b); });

// ---------------------------------------------------------------- top bar

const markSvg = '<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7"/><rect x="7" y="8" width="5" height="16" rx="1.5"/><rect x="14" y="8" width="5" height="11" rx="1.5"/><rect x="21" y="8" width="5" height="7" rx="1.5"/></svg>';

function renderTopbar(route) {
  if (!state.me) { topbar.hidden = true; topbar.innerHTML = ''; return; }
  topbar.hidden = false;
  const inProject = route.section === 'p';
  const tab = (href, label, current) => `<a href="${href}" ${current ? 'aria-current="page"' : ''}>${label}</a>`;
  let middle = '';
  if (inProject) {
    const k = encodeURIComponent(route.key);
    middle = `<div class="topbar__project">
      <label class="visually-hidden" for="project-switch">Project</label>
      <select class="select select--inline project-switch" id="project-switch">${state.projects.map((p) => `<option value="${esc(p.key)}" ${p.key === route.key ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
      <nav class="tabs" aria-label="Project">
        ${tab(`#/p/${k}/board`, 'Board', route.page === 'board')}
        ${tab(`#/p/${k}/backlog`, 'Backlog', route.page === 'backlog')}
        ${tab(`#/p/${k}/sprints`, 'Sprints', route.page === 'sprints')}
        ${tab(`#/p/${k}/members`, 'Members', route.page === 'members')}
      </nav></div>`;
  } else {
    middle = `<div class="topbar__project"><nav class="tabs" aria-label="Main">
      ${tab('#/projects', 'Projects', route.section === 'projects')}
      ${state.me.is_admin ? tab('#/admin', 'People and roles', route.section === 'admin') : ''}
    </nav></div>`;
  }
  topbar.innerHTML = `<div class="wrap topbar__row">
    <a class="wordmark" href="#/projects" aria-label="Devboard, all projects">${markSvg}Devboard</a>
    ${middle}
    <div class="topbar__end">
      ${themeToggle()}
      <details class="menu">
        <summary aria-label="Account menu">${avatar(state.me.id)}<span>${esc(state.me.display_name)}</span></summary>
        <div class="menu__panel">
          <p class="menu__who">${esc(state.me.email)}${state.me.is_admin ? '<br>Admin' : ''}</p>
          <a href="#/projects">All projects</a>
          ${state.me.is_admin ? '<a href="#/admin">People and roles</a>' : ''}
          <a href="#/account">Account</a>
          <button type="button" id="signout">Sign out</button>
        </div>
      </details>
    </div></div>`;
  topbar.querySelector('#project-switch')?.addEventListener('change', (e) => { location.hash = `#/p/${encodeURIComponent(e.target.value)}/${route.page}`; });
  topbar.querySelector('#signout').addEventListener('click', async () => { await sb.auth.signOut(); });
  topbar.querySelector('.menu').addEventListener('click', (e) => { if (e.target.closest('a')) e.currentTarget.removeAttribute('open'); });
}
document.addEventListener('click', (e) => { const m = topbar.querySelector('.menu[open]'); if (m && !m.contains(e.target)) m.removeAttribute('open'); });

// ---------------------------------------------------------------- auth views

const miniBoard = `<div class="mini" aria-hidden="true">
  <section class="tray" data-state="new"><div class="tray__head"><h2>New</h2></div><ul class="tray__list">
    <li class="label is-blocked"><span class="type type--bug">Bug</span><p>Reset link opens the wrong page</p><span class="chips"><span class="chip chip--blocked">blocked</span></span><div class="label__foot"><span class="wid">#14</span></div></li>
    <li class="label"><span class="type type--story">Story</span><p>Export the backlog as CSV</p><div class="label__foot"><span class="wid">#16</span></div></li></ul></section>
  <section class="tray" data-state="active"><div class="tray__head"><h2>Active</h2></div><ul class="tray__list">
    <li class="label"><span class="type type--task">Task</span><p>Write the sprint review notes</p><div class="label__foot"><span class="wid">#11</span></div></li></ul></section>
  <section class="tray" data-state="done"><div class="tray__head"><h2>Done</h2></div><ul class="tray__list">
    <li class="label"><span class="type type--story">Story</span><p>Invite the team to the project</p><span class="stamp"><span>Done 3 Dec</span><span>by you</span></span><div class="label__foot"><span class="wid">#9</span></div></li></ul></section>
</div>`;

function authShell(card) {
  return `<div class="wrap auth">
    <div class="auth__intro">
      <h1>Plan the sprint. Move the card.</h1>
      <p class="lead">Every finished card carries the date and who finished it.</p>
      ${miniBoard}
    </div>
    <div class="auth__card">${card}</div>
    <div class="auth__theme">${themeToggle()}</div>
  </div>`;
}

function formError(form, msg) {
  const help = form.querySelector('.help[aria-live]');
  help.textContent = msg; help.classList.toggle('is-error', !!msg);
}

function validate(form) {
  form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
  const bad = [...form.elements].find((el) => el.willValidate && !el.checkValidity());
  if (bad) { bad.setAttribute('aria-invalid', 'true'); bad.focus(); formError(form, bad.validationMessage); return false; }
  formError(form, '');
  return true;
}

function viewSignin() {
  main.innerHTML = authShell(`<h2>Sign in</h2>
    <form data-form="signin" novalidate>
      <label class="field"><span>Email</span><input class="input" name="email" type="email" autocomplete="email" required autofocus></label>
      <label class="field"><span>Password</span><input class="input" name="password" type="password" autocomplete="current-password" required></label>
      <a class="auth__forgot auth__switch" href="#/forgot" style="margin:0">Forgot your password?</a>
      <button class="btn btn--primary btn--wide" type="submit">Sign in</button>
      <p class="help" aria-live="polite"></p>
    </form>
    <p class="auth__switch">New here? <a href="#/signup">Create an account</a></p>`);
  view.forms.signin = async (form, e) => {
    if (!validate(form)) return;
    const fd = new FormData(form);
    await busy(e.submitter, async () => {
      const { error } = await sb.auth.signInWithPassword({ email: fd.get('email').trim(), password: fd.get('password') });
      if (error) {
        formError(form, /confirm/i.test(error.message) ? 'Confirm your email first: open the link we sent you, then sign in.' : /invalid/i.test(error.message) ? 'That email and password do not match an account.' : explain(error));
        return;
      }
      state.session = (await sb.auth.getSession()).data.session;
      await boot();
      location.hash = '#/projects';
    });
  };
}

function viewSignup() {
  main.innerHTML = authShell(`<h2>Create an account</h2>
    <form data-form="signup" novalidate>
      <label class="field"><span>Your name</span><input class="input" name="name" autocomplete="name" required maxlength="60" autofocus></label>
      <label class="field"><span>Email</span><input class="input" name="email" type="email" autocomplete="email" required></label>
      <label class="field"><span>Password</span><input class="input" name="password" type="password" autocomplete="new-password" required minlength="8" aria-describedby="pw-help"><small class="help" id="pw-help">At least 8 characters.</small></label>
      <button class="btn btn--primary btn--wide" type="submit">Create account</button>
      <p class="help" aria-live="polite"></p>
    </form>
    <p class="auth__switch">Already have an account? <a href="#/signin">Sign in</a></p>`);
  view.forms.signup = async (form, e) => {
    if (!validate(form)) return;
    const fd = new FormData(form);
    const email = fd.get('email').trim();
    await busy(e.submitter, async () => {
      const { data, error } = await sb.auth.signUp({
        email, password: fd.get('password'),
        options: { data: { display_name: fd.get('name').trim() }, emailRedirectTo: location.origin + location.pathname },
      });
      if (error) return formError(form, /registered/i.test(error.message) ? 'An account with that email exists. Sign in instead.' : explain(error));
      if (data.session) {
        state.session = data.session;
        await boot();
        location.hash = '#/projects';
      } else {
        form.closest('.auth__card').innerHTML = `<h2>Check your inbox</h2><p>We sent a confirmation link to <strong>${esc(email)}</strong>. Open it, then sign in.</p><p class="auth__switch"><a href="#/signin">Go to sign in</a></p>`;
      }
    });
  };
}

function viewForgot() {
  main.innerHTML = authShell(`<h2>Reset your password</h2>
    <form data-form="forgot" novalidate>
      <label class="field"><span>Email</span><input class="input" name="email" type="email" autocomplete="email" required autofocus></label>
      <button class="btn btn--primary btn--wide" type="submit">Send reset link</button>
      <p class="help" aria-live="polite"></p>
    </form>
    <p class="auth__switch"><a href="#/signin">Back to sign in</a></p>`);
  view.forms.forgot = async (form, e) => {
    if (!validate(form)) return;
    const email = new FormData(form).get('email').trim();
    await busy(e.submitter, async () => {
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
      if (error) return formError(form, explain(error));
      formError(form, `If ${email} has an account, a reset link is on its way.`);
    });
  };
}

function viewReset() {
  if (!state.session) { location.hash = '#/forgot'; return; }
  main.innerHTML = authShell(`<h2>Choose a new password</h2>
    <form data-form="reset" novalidate>
      <label class="field"><span>New password</span><input class="input" name="password" type="password" autocomplete="new-password" required minlength="8" autofocus></label>
      <button class="btn btn--primary btn--wide" type="submit">Save new password</button>
      <p class="help" aria-live="polite"></p>
    </form>`);
  view.forms.reset = async (form, e) => {
    if (!validate(form)) return;
    await busy(e.submitter, async () => {
      await q(sb.auth.updateUser({ password: new FormData(form).get('password') }));
      await boot();
      toast('Password saved.');
      location.hash = '#/projects';
    });
  };
}

// ---------------------------------------------------------------- projects

function projectDialog(project, onSaved) {
  const isNew = !project;
  openDialog(`<form novalidate>
    <h2 id="dialog-title">${isNew ? 'New project' : 'Edit project'}</h2>
    <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${esc(project?.name)}" autofocus></label>
    <label class="field"><span>Key</span><input class="input" name="key" required pattern="[A-Z][A-Z0-9]{1,9}" maxlength="10" value="${esc(project?.key)}" ${isNew ? '' : 'readonly'} aria-describedby="key-help" style="text-transform:uppercase"><small class="help" id="key-help">2 to 10 capitals or digits, used in links. ${isNew ? '' : 'The key cannot change.'}</small></label>
    <label class="field"><span>Description</span><textarea class="textarea" name="description" maxlength="500">${esc(project?.description)}</textarea></label>
    <div class="dialog__actions"><button class="btn btn--primary" type="submit">${isNew ? 'Create project' : 'Save changes'}</button><button class="btn btn--text" type="button" data-close>Cancel</button></div>
  </form>`, {
    onSubmit: async (fd) => {
      const row = { name: fd.get('name').trim(), description: fd.get('description').trim() };
      if (isNew) {
        row.key = fd.get('key').trim().toUpperCase();
        await q(sb.from('projects').insert(row));
        toast(`Created ${row.name}. Add its members next.`);
        await loadProjects();
        location.hash = `#/p/${encodeURIComponent(row.key)}/members`;
      } else {
        await q(sb.from('projects').update(row).eq('id', project.id));
        toast('Saved project.');
        await loadProjects();
        onSaved?.();
      }
      return true;
    },
  });
  const key = dialog.querySelector('[name=key]');
  key.addEventListener('input', () => { const p = key.selectionStart; key.value = key.value.toUpperCase(); key.setSelectionRange(p, p); });
}

async function viewProjects(route, rid) {
  main.innerHTML = skeleton(4);
  const [memberships, active] = await Promise.all([
    q(sb.from('project_members').select('project_id, role, can_manage_sprints').eq('user_id', state.session.user.id)),
    q(sb.from('sprints').select('project_id, name, end_date').eq('state', 'active')),
  ]);
  await loadProjects();
  if (rid !== renderId) return;
  const roleOf = new Map(memberships.map((m) => [m.project_id, m]));
  const activeOf = new Map(active.map((s) => [s.project_id, s]));
  const admin = state.me.is_admin;
  const rows = state.projects.map((p) => {
    const m = roleOf.get(p.id);
    const s = activeOf.get(p.id);
    const role = m ? (m.role === 'leader' ? '<span class="tag tag--leader">Team leader</span>' : 'Member') : '<span class="muted">Not a member</span>';
    return `<tr>
      <td data-label="Key"><span class="mono">${esc(p.key)}</span></td>
      <td class="cell-title"><a href="#/p/${encodeURIComponent(p.key)}/board">${esc(p.name)}</a>${p.description ? `<div class="muted">${esc(p.description)}</div>` : ''}</td>
      <td data-label="Your role">${role}</td>
      <td data-label="Active sprint">${s ? `${esc(s.name)} <span class="muted">until <span class="mono">${esc(fmtDate(s.end_date))}</span></span>` : '<span class="muted">None</span>'}</td>
      ${admin ? `<td><button class="btn btn--text" type="button" data-action="edit" data-id="${p.id}">Edit</button><button class="btn btn--text btn--danger" type="button" data-action="delete" data-id="${p.id}">Delete</button></td>` : ''}
    </tr>`;
  }).join('');
  const empty = admin
    ? `<div class="empty"><h2>No projects yet</h2><p>A project holds its own members, sprints and board. Create the first one, then add people to it.</p><button class="btn btn--primary" type="button" data-action="new">New project</button></div>`
    : `<div class="empty"><h2>You are not on a project yet</h2><p>The admin adds people to projects. Send them the email you signed up with: <strong>${esc(state.me.email)}</strong>.</p></div>`;
  main.innerHTML = `<div class="wrap page">
    <div class="page__head"><div><h1>Projects</h1><p>${admin ? 'Every project in Devboard. You create projects and choose their members.' : 'The projects you are a member of.'}</p></div>
    ${admin && state.projects.length ? '<div class="page__actions"><button class="btn btn--primary" type="button" data-action="new">New project</button></div>' : ''}</div>
    ${state.projects.length ? `<div class="table-wrap"><table class="table table--stack"><thead><tr><th>Key</th><th>Name</th><th>Your role</th><th>Active sprint</th>${admin ? '<th><span class="visually-hidden">Actions</span></th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>` : empty}
  </div>`;
  const reload = () => route.rerender();
  view.actions.new = () => projectDialog(null);
  view.actions.edit = (el) => projectDialog(state.projects.find((p) => p.id === el.dataset.id), reload);
  view.actions.delete = (el) => {
    const p = state.projects.find((x) => x.id === el.dataset.id);
    if (!confirm(`Delete ${p.name} (${p.key}) with all its sprints and work items? This cannot be undone.`)) return;
    busy(el, async () => { await q(sb.from('projects').delete().eq('id', p.id)); toast(`Deleted ${p.name}.`); await loadProjects(); reload(); });
  };
}

// ---------------------------------------------------------------- board

const plusSvg = '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const chevron = (dir) => `<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="${dir === 'l' ? 'M10 3 5 8l5 5' : 'M6 3l5 5-5 5'}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function labelHtml(it, idx) {
  const i = STATES.findIndex((s) => s.id === it.state);
  const blocked = (it.tags || []).some(isBlockedTag);
  return `<li class="label${blocked ? ' is-blocked' : ''}" draggable="true" data-id="${it.id}">
    <span class="type type--${it.type}">${typeName(it.type)}${blocked ? '<span class="visually-hidden">, blocked</span>' : ''}</span>
    <button class="label__open" type="button" data-action="open" data-id="${it.id}">${esc(it.title)}</button>
    ${tagsHtml(it.tags)}
    ${it.state === 'done' && it.done_at ? `<span class="stamp"><span>Done ${esc(fmtDate(it.done_at))}</span><span>by ${esc(it.done_by === state.session.user.id ? 'you' : nameOf(it.done_by))}</span></span>` : ''}
    <div class="label__foot">
      <span class="wid">#${it.id}</span>
      <span class="label__who">${it.assignee_id ? `${avatar(it.assignee_id)}<span>${esc(nameOf(it.assignee_id))}</span>` : '<span class="muted">Unassigned</span>'}</span>
      ${it.points != null ? `<span class="points" title="Story points">${it.points} pt</span>` : ''}
      <span class="move-keys">
        <button type="button" data-action="move" data-id="${it.id}" data-dir="-1" aria-label="Move #${it.id} to ${i > 0 ? STATES[i - 1].name : ''}" ${i === 0 ? 'disabled' : ''}>${chevron('l')}</button>
        <button type="button" data-action="move" data-id="${it.id}" data-dir="1" aria-label="Move #${it.id} to ${i < 3 ? STATES[i + 1].name : ''}" ${i === 3 ? 'disabled' : ''}>${chevron('r')}</button>
      </span>
    </div>
  </li>`;
}

async function viewBoard(route, rid, project) {
  const sprints = sortedSprints(project);
  const pick = route.params.get('sprint');
  const sprint = pick === 'backlog' ? null : sprints.find((s) => s.id === pick) || sprints.find((s) => s.state === 'active') || sprints.find((s) => s.state === 'planned') || null;
  const mine = route.params.get('mine') === '1';
  let items = [];

  const load = async () => {
    let query = sb.from('work_items').select('*').eq('project_id', project.id).order('position');
    query = sprint ? query.eq('sprint_id', sprint.id) : query.is('sprint_id', null);
    items = await q(query);
  };

  const draw = () => {
    const shown = mine ? items.filter((it) => it.assignee_id === state.session.user.id) : items;
    const pts = (list) => list.reduce((n, it) => n + (it.points || 0), 0);
    const done = items.filter((it) => it.state === 'done');
    const daysLeft = sprint ? Math.ceil((new Date(sprint.end_date + 'T23:59') - new Date()) / 86400000) : null;
    const setParam = (k, v) => { const p = new URLSearchParams(route.params); v == null ? p.delete(k) : p.set(k, v); return `#/p/${encodeURIComponent(project.key)}/board${p.size ? '?' + p : ''}`; };
    main.innerHTML = `<div class="wrap page">
      <div class="page__head">
        <div><h1>${sprint ? esc(sprint.name) : 'Backlog board'}</h1><p>${esc(project.name)}${sprint ? '' : ', work items not in any sprint'}</p></div>
        <div class="page__actions">
          <div class="filters" role="group" aria-label="Board filters">
            <label class="pick"><span class="pick__label">Sprint</span><select class="pick__select" data-change="sprint">
              ${sprints.map((s) => `<option value="${s.id}" ${sprint?.id === s.id ? 'selected' : ''}>${esc(s.name)}${s.state === 'active' ? ' (active)' : s.state === 'closed' ? ' (closed)' : ''}</option>`).join('')}
              <option value="backlog" ${!sprint ? 'selected' : ''}>Backlog, no sprint</option>
            </select></label>
            <label class="pick"><span class="pick__label">Show</span><select class="pick__select" data-change="mine">
              <option value="" ${mine ? '' : 'selected'}>All work</option>
              <option value="1" ${mine ? 'selected' : ''}>Only mine</option>
            </select></label>
          </div>
          <button class="btn btn--primary" type="button" data-action="add">${plusSvg}Add work item</button>
        </div>
      </div>
      ${sprint ? `<div class="sprint-bar"><dl>
        <div><dt>Dates</dt><dd>${esc(fmtDate(sprint.start_date))} to ${esc(fmtDate(sprint.end_date))}</dd></div>
        <div><dt>${sprint.state === 'closed' ? 'Closed' : daysLeft >= 0 ? 'Days left' : 'Ended'}</dt><dd>${sprint.state === 'closed' ? '' : daysLeft >= 0 ? daysLeft : `${-daysLeft} days ago`}</dd></div>
        <div><dt>Points done</dt><dd>${pts(done)} of ${pts(items)}</dd></div>
        <div><dt>Items done</dt><dd>${done.length} of ${items.length}</dd></div>
        ${sprint.goal ? `<div class="sprint-goal"><dt>Goal</dt><dd>${esc(sprint.goal)}</dd></div>` : ''}
      </dl>
      ${sprint.state === 'planned' && project.can.sprints ? `<button class="btn" type="button" data-action="start">Start this sprint</button>` : ''}</div>` : ''}
      ${!sprints.length && !items.length ? `<div class="empty"><h2>Nothing on the board yet</h2><p>Add work items here, or ${project.can.sprints ? '<a href="#/p/' + encodeURIComponent(project.key) + '/sprints">plan a sprint</a> to give them dates' : 'ask a team leader to plan a sprint'}.</p></div>` : ''}
      <div class="board" role="list" aria-label="Board columns">
        ${STATES.map((s) => {
          const col = shown.filter((it) => it.state === s.id);
          return `<section class="tray" data-state="${s.id}" role="listitem" aria-labelledby="col-${s.id}">
            <div class="tray__head"><h2 id="col-${s.id}">${s.name}</h2><span class="tray__count" aria-label="${col.length} items">${col.length}</span></div>
            ${s.id === 'new' ? `<button class="tray__add" type="button" data-action="add" data-state="new">${plusSvg}Add work item</button>` : ''}
            <ul class="tray__list" data-drop="${s.id}">${col.length ? col.map(labelHtml).join('') : `<li class="tray__empty">${s.id === 'new' ? 'No new work yet.' : 'Drag a card here.'}</li>`}</ul>
          </section>`;
        }).join('')}
      </div>
    </div>`;
    void setParam;
    view.changes.sprint = (el) => { location.hash = setParam('sprint', el.value); };
    view.changes.mine = (el) => { location.hash = setParam('mine', el.value || null); };
  };

  const refresh = async () => { try { await load(); if (rid === renderId && !document.querySelector('.label.is-dragging')) draw(); } catch (e) { toast(explain(e), true); } };

  // Moves an item to a state at an index; optimistic, reverts on failure.
  const moveTo = async (id, toState, beforeId = null) => {
    const it = items.find((x) => x.id === id);
    if (!it) return;
    const col = items.filter((x) => x.state === toState && x.id !== id).sort((a, b) => a.position - b.position);
    const at = beforeId == null ? col.length : col.findIndex((x) => x.id === beforeId);
    const prev = col[at - 1]?.position, next = col[at]?.position;
    const position = prev != null && next != null ? (prev + next) / 2 : prev != null ? prev + 1024 : next != null ? next - 1024 : 1024;
    const was = { state: it.state, position: it.position, done_at: it.done_at, done_by: it.done_by };
    const becameDone = toState === 'done' && it.state !== 'done';
    Object.assign(it, { state: toState, position });
    if (becameDone) Object.assign(it, { done_at: new Date().toISOString(), done_by: state.session.user.id });
    items.sort((a, b) => a.position - b.position);
    draw();
    if (becameDone) document.querySelector(`.label[data-id="${id}"]`)?.classList.add('is-stamped');
    try {
      const saved = await q(sb.from('work_items').update({ state: toState, position }).eq('id', id).select().single());
      Object.assign(it, saved);
    } catch (e) {
      Object.assign(it, was); draw(); toast(explain(e), true);
    }
  };

  main.innerHTML = boardSkeleton();
  await load();
  if (rid !== renderId) return;
  draw();
  view.cleanup = watchItems(project.id, refresh);

  view.actions.add = () => itemDialog(project, null, { sprint_id: sprint?.id ?? null }, refresh);
  view.actions.open = (el) => itemDialog(project, items.find((x) => x.id === Number(el.dataset.id)), null, refresh);
  view.actions.move = (el) => {
    const it = items.find((x) => x.id === Number(el.dataset.id));
    const i = STATES.findIndex((s) => s.id === it.state) + Number(el.dataset.dir);
    if (STATES[i]) moveTo(it.id, STATES[i].id).then(() => document.querySelector(`.label[data-id="${it.id}"] [data-dir="${el.dataset.dir}"]:not(:disabled), .label[data-id="${it.id}"] .label__open`)?.focus());
  };
  view.actions.start = (el) => busy(el, async () => {
    await q(sb.from('sprints').update({ state: 'active' }).eq('id', sprint.id));
    toast(`Started ${sprint.name}.`);
    route.rerender();
  });

  // drag and drop between and within trays
  let dragId = null;
  view.drag = {
    start: (e) => { const li = e.target.closest('.label[data-id]'); if (!li) return; dragId = Number(li.dataset.id); li.classList.add('is-dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(dragId)); },
    end: (e) => { e.target.closest('.label')?.classList.remove('is-dragging'); document.querySelectorAll('.is-over').forEach((el) => el.classList.remove('is-over')); dragId = null; },
    over: (e) => { const list = e.target.closest('[data-drop]'); if (!list || dragId == null) return; e.preventDefault(); document.querySelectorAll('.is-over').forEach((el) => el !== list && el.classList.remove('is-over')); list.classList.add('is-over'); },
    drop: (e) => {
      const list = e.target.closest('[data-drop]'); if (!list || dragId == null) return;
      e.preventDefault();
      const after = [...list.querySelectorAll('.label[data-id]:not(.is-dragging)')].find((li) => { const r = li.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
      const id = dragId; dragId = null;
      moveTo(id, list.dataset.drop, after ? Number(after.dataset.id) : null);
    },
  };
}

// ---------------------------------------------------------------- backlog

async function viewBacklog(route, rid, project) {
  const all = route.params.get('show') === 'all';
  const sprints = sortedSprints(project);
  const sprintName = new Map(sprints.map((s) => [s.id, s.name]));
  let items = [];
  const load = async () => {
    let query = sb.from('work_items').select('*').eq('project_id', project.id).order('id', { ascending: false });
    if (!all) query = query.is('sprint_id', null);
    items = await q(query);
  };
  const draw = () => {
    const k = encodeURIComponent(project.key);
    const openSprints = sprints.filter((s) => s.state !== 'closed');
    main.innerHTML = `<div class="wrap page">
      <div class="page__head"><div><h1>Backlog</h1><p>${all ? 'Every work item in ' + esc(project.name) + '.' : 'Work items not planned into a sprint yet.'}</p></div>
        <nav class="tabs" aria-label="Backlog filter">
          <a href="#/p/${k}/backlog" ${!all ? 'aria-current="page"' : ''}>Not in a sprint</a>
          <a href="#/p/${k}/backlog?show=all" ${all ? 'aria-current="page"' : ''}>All work items</a>
        </nav></div>
      <form class="inline-form" data-form="quickadd" novalidate>
        <label class="field"><span>New work item</span><input class="input" name="title" required maxlength="200" placeholder="What needs doing?"></label>
        <label class="field" style="flex:0 0 9rem"><span>Type</span><select class="select" name="type">${TYPES.map((t) => `<option value="${t.id}">${t.name}</option>`).join('')}</select></label>
        <button class="btn btn--primary" type="submit" style="min-height:40px">Add to backlog</button>
      </form>
      ${items.length ? `<div class="table-wrap"><table class="table table--stack">
        <thead><tr><th>ID</th><th>Title</th><th>Type</th><th>State</th><th>Assigned to</th><th class="num">Points</th><th>Sprint</th></tr></thead>
        <tbody>${items.map((it) => `<tr>
          <td data-label="ID"><span class="wid">#${it.id}</span></td>
          <td class="cell-title"><a href="#" data-action="open" data-id="${it.id}">${esc(it.title)}</a>${tagsHtml(it.tags)}</td>
          <td data-label="Type"><span class="type type--${it.type}">${typeName(it.type)}</span></td>
          <td data-label="State">${stateName(it.state)}</td>
          <td data-label="Assigned to">${it.assignee_id ? esc(nameOf(it.assignee_id)) : '<span class="muted">Unassigned</span>'}</td>
          <td class="num" data-label="Points">${it.points ?? '<span class="muted">–</span>'}</td>
          <td><label class="visually-hidden" for="sp-${it.id}">Sprint for #${it.id}</label><select class="select select--inline" id="sp-${it.id}" data-change="sprint" data-id="${it.id}">
            <option value="">No sprint</option>
            ${openSprints.map((s) => `<option value="${s.id}" ${s.id === it.sprint_id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
            ${it.sprint_id && !openSprints.some((s) => s.id === it.sprint_id) ? `<option value="${it.sprint_id}" selected>${esc(sprintName.get(it.sprint_id))} (closed)</option>` : ''}
          </select></td>
        </tr>`).join('')}</tbody></table></div>`
      : `<div class="empty"><h2>${all ? 'No work items yet' : 'The backlog is clear'}</h2><p>${all ? 'Add the first one above.' : 'Everything is planned into a sprint. Add new work above when it comes up.'}</p></div>`}
    </div>`;
  };
  const refresh = async () => { try { await load(); if (rid === renderId && !main.contains(document.activeElement?.closest('form, select'))) draw(); } catch (e) { toast(explain(e), true); } };
  main.innerHTML = skeleton(8);
  await load();
  if (rid !== renderId) return;
  draw();
  view.cleanup = watchItems(project.id, refresh);
  view.actions.open = (el, e) => { e.preventDefault(); itemDialog(project, items.find((x) => x.id === Number(el.dataset.id)), null, refresh); };
  view.forms.quickadd = async (form, e) => {
    const input = form.elements.title;
    if (!input.value.trim()) { input.setAttribute('aria-invalid', 'true'); input.focus(); return; }
    input.removeAttribute('aria-invalid');
    await busy(e.submitter, async () => {
      const row = await q(sb.from('work_items').insert({ project_id: project.id, title: input.value.trim(), type: form.elements.type.value, position: Date.now() }).select('id').single());
      toast(`Added #${row.id} to the backlog.`);
      input.value = '';
      await refresh();
      main.querySelector('[data-form=quickadd] [name=title]')?.focus();
    });
  };
  view.changes.sprint = (el) => busy(el, async () => {
    const id = Number(el.dataset.id);
    await q(sb.from('work_items').update({ sprint_id: el.value || null }).eq('id', id));
    toast(el.value ? `Moved #${id} to ${sprintName.get(el.value)}.` : `Moved #${id} to the backlog.`);
    await refresh();
  });
}

// ---------------------------------------------------------------- sprints

function sprintDialog(project, sprint, onSaved) {
  const isNew = !sprint;
  const today = isoDay(new Date());
  const last = [...project.sprints].sort((a, b) => b.end_date.localeCompare(a.end_date))[0];
  const start = sprint?.start_date || (last && last.end_date >= today ? addDays(last.end_date, 1) : today);
  openDialog(`<form novalidate>
    <h2 id="dialog-title">${isNew ? 'New sprint' : 'Edit sprint'}</h2>
    <label class="field"><span>Name</span><input class="input" name="name" required maxlength="80" value="${esc(sprint?.name || `Sprint ${project.sprints.length + 1}`)}" autofocus></label>
    <div class="dialog__row">
      <label class="field"><span>Starts</span><input class="input" name="start_date" type="date" required value="${start}"></label>
      <label class="field"><span>Ends</span><input class="input" name="end_date" type="date" required value="${sprint?.end_date || addDays(start, 13)}"></label>
    </div>
    <label class="field"><span>Sprint goal</span><textarea class="textarea" name="goal" maxlength="500" placeholder="What the team means to finish by the end date">${esc(sprint?.goal)}</textarea></label>
    <div class="dialog__actions"><button class="btn btn--primary" type="submit">${isNew ? 'Create sprint' : 'Save changes'}</button><button class="btn btn--text" type="button" data-close>Cancel</button></div>
  </form>`, {
    onSubmit: async (fd) => {
      const row = { name: fd.get('name').trim(), start_date: fd.get('start_date'), end_date: fd.get('end_date'), goal: fd.get('goal').trim() };
      if (row.end_date < row.start_date) throw new Error('The end date must be on or after the start date.');
      if (isNew) await q(sb.from('sprints').insert({ ...row, project_id: project.id }));
      else await q(sb.from('sprints').update(row).eq('id', sprint.id));
      toast(isNew ? `Created ${row.name}.` : `Saved ${row.name}.`);
      onSaved();
      return true;
    },
  });
}

async function viewSprints(route, rid, project) {
  main.innerHTML = skeleton(5);
  const items = await q(sb.from('work_items').select('id, sprint_id, state, points').eq('project_id', project.id).not('sprint_id', 'is', null));
  if (rid !== renderId) return;
  const sprints = sortedSprints(project);
  const can = project.can.sprints;
  const k = encodeURIComponent(project.key);
  const stats = (id) => {
    const list = items.filter((it) => it.sprint_id === id);
    const done = list.filter((it) => it.state === 'done');
    const pts = (l) => l.reduce((n, it) => n + (it.points || 0), 0);
    return { n: list.length, open: list.length - done.length, done: done.length, pts: pts(list), ptsDone: pts(done) };
  };
  main.innerHTML = `<div class="wrap page">
    <div class="page__head"><div><h1>Sprints</h1><p>${can ? 'Plan, start and complete sprints for ' + esc(project.name) + '.' : 'Team leaders and people the admin chose plan sprints here.'}</p></div>
      ${can && sprints.length ? '<div class="page__actions"><button class="btn btn--primary" type="button" data-action="new">New sprint</button></div>' : ''}</div>
    ${sprints.length ? `<div class="table-wrap"><table class="table table--stack">
      <thead><tr><th>Sprint</th><th>Dates</th><th>State</th><th class="num">Items done</th><th class="num">Points done</th>${can ? '<th><span class="visually-hidden">Actions</span></th>' : ''}</tr></thead>
      <tbody>${sprints.map((s) => { const st = stats(s.id); return `<tr>
        <td class="cell-title"><a href="#/p/${k}/board?sprint=${s.id}">${esc(s.name)}</a>${s.goal ? `<div class="muted">${esc(s.goal)}</div>` : ''}</td>
        <td data-label="Dates"><span class="mono">${esc(fmtDate(s.start_date))} to ${esc(fmtDate(s.end_date))}</span></td>
        <td data-label="State">${s.state === 'active' ? '<span class="tag tag--active">Active</span>' : s.state === 'planned' ? '<span class="tag">Planned</span>' : '<span class="muted">Closed</span>'}</td>
        <td class="num" data-label="Items done">${st.done} of ${st.n}</td>
        <td class="num" data-label="Points done">${st.ptsDone} of ${st.pts}</td>
        ${can ? `<td>${s.state === 'planned' ? `<button class="btn btn--text" type="button" data-action="start" data-id="${s.id}">Start</button>` : ''}${s.state === 'active' ? `<button class="btn btn--text" type="button" data-action="complete" data-id="${s.id}" data-open="${st.open}">Complete</button>` : ''}<button class="btn btn--text" type="button" data-action="edit" data-id="${s.id}">Edit</button><button class="btn btn--text btn--danger" type="button" data-action="delete" data-id="${s.id}" data-n="${st.n}">Delete</button></td>` : ''}
      </tr>`; }).join('')}</tbody></table></div>`
    : `<div class="empty"><h2>No sprints yet</h2><p>${can ? 'A sprint gives a set of work items a start date, an end date and a goal.' : 'A team leader will plan the first sprint. Until then, work items live in the backlog.'}</p>${can ? '<button class="btn btn--primary" type="button" data-action="new">New sprint</button>' : `<a class="btn" href="#/p/${k}/backlog">Open the backlog</a>`}</div>`}
  </div>`;
  const reload = () => route.rerender();
  const byId = (id) => project.sprints.find((s) => s.id === id);
  view.actions.new = () => sprintDialog(project, null, reload);
  view.actions.edit = (el) => sprintDialog(project, byId(el.dataset.id), reload);
  view.actions.start = (el) => busy(el, async () => { await q(sb.from('sprints').update({ state: 'active' }).eq('id', el.dataset.id)); toast(`Started ${byId(el.dataset.id).name}.`); reload(); });
  view.actions.complete = (el) => {
    const s = byId(el.dataset.id), open = Number(el.dataset.open);
    if (!confirm(open ? `Complete ${s.name}? Its ${open} unfinished work item${open === 1 ? '' : 's'} go back to the backlog.` : `Complete ${s.name}?`)) return;
    busy(el, async () => {
      if (open) await q(sb.from('work_items').update({ sprint_id: null }).eq('sprint_id', s.id).neq('state', 'done'));
      await q(sb.from('sprints').update({ state: 'closed' }).eq('id', s.id));
      toast(`Completed ${s.name}.`); reload();
    });
  };
  view.actions.delete = (el) => {
    const s = byId(el.dataset.id), n = Number(el.dataset.n);
    if (!confirm(`Delete ${s.name}?${n ? ` Its ${n} work item${n === 1 ? '' : 's'} move to the backlog.` : ''}`)) return;
    busy(el, async () => { await q(sb.from('sprints').delete().eq('id', s.id)); toast(`Deleted ${s.name}.`); reload(); });
  };
}

// ---------------------------------------------------------------- members

async function viewMembers(route, rid, project) {
  const admin = project.can.admin;
  const inProject = new Set(project.members.map((m) => m.user_id));
  const others = [...state.people.values()].filter((p) => !inProject.has(p.id));
  main.innerHTML = `<div class="wrap page">
    <div class="page__head"><div><h1>Members</h1><p>${admin ? 'You choose who is on ' + esc(project.name) + ', who leads it and who may plan sprints.' : 'Who is on ' + esc(project.name) + '. Only the admin changes this list.'}</p></div></div>
    ${admin ? (others.length ? `<form class="inline-form" data-form="add" novalidate>
      <label class="field"><span>Person</span><select class="select" name="user_id" required><option value="">Choose someone who has signed up</option>${others.map((p) => `<option value="${p.id}">${esc(p.display_name)} (${esc(p.email)})</option>`).join('')}</select></label>
      <label class="field" style="flex:0 0 10rem"><span>Role</span><select class="select" name="role"><option value="member">Member</option><option value="leader">Team leader</option></select></label>
      <label class="check" style="min-height:40px"><input type="checkbox" name="sprints"> Can manage sprints</label>
      <button class="btn btn--primary" type="submit" style="min-height:40px">Add member</button>
    </form>` : `<p class="muted" style="margin-bottom:24px">Everyone who has signed up is on this project. To add someone new, send them the sign-up link from <a href="#/admin">People and roles</a>.</p>`) : ''}
    ${project.members.length ? `<div class="table-wrap"><table class="table table--stack">
      <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Sprints</th>${admin ? '<th><span class="visually-hidden">Actions</span></th>' : ''}</tr></thead>
      <tbody>${project.members.map((m) => { const p = state.people.get(m.user_id); return `<tr>
        <td class="cell-title"><span class="label__who">${avatar(m.user_id)}<span>${esc(p?.display_name)}</span></span></td>
        <td data-label="Email">${esc(p?.email)}</td>
        <td data-label="Role">${admin ? `<label class="visually-hidden" for="role-${m.user_id}">Role for ${esc(p?.display_name)}</label><select class="select select--inline" id="role-${m.user_id}" data-change="role" data-id="${m.user_id}"><option value="member" ${m.role === 'member' ? 'selected' : ''}>Member</option><option value="leader" ${m.role === 'leader' ? 'selected' : ''}>Team leader</option></select>` : m.role === 'leader' ? '<span class="tag tag--leader">Team leader</span>' : 'Member'}</td>
        <td data-label="Sprints">${m.role === 'leader' ? '<span class="muted">Leads, so yes</span>' : admin ? `<label class="check"><input type="checkbox" data-change="sprints" data-id="${m.user_id}" ${m.can_manage_sprints ? 'checked' : ''}> Can manage</label>` : m.can_manage_sprints ? 'Can manage' : '<span class="muted">No</span>'}</td>
        ${admin ? `<td><button class="btn btn--text btn--danger" type="button" data-action="remove" data-id="${m.user_id}">Remove</button></td>` : ''}
      </tr>`; }).join('')}</tbody></table></div>`
    : `<div class="empty"><h2>No members yet</h2><p>${admin ? 'Add the people who work on this project. Pick a team leader to let them plan sprints.' : 'The admin has not added anyone yet.'}</p></div>`}
  </div>`;
  if (!admin) return;
  const reload = () => route.rerender();
  const update = (el, patch, msg) => busy(el, async () => {
    await q(sb.from('project_members').update(patch).eq('project_id', project.id).eq('user_id', el.dataset.id));
    toast(msg); reload();
  });
  view.forms.add = async (form, e) => {
    const sel = form.elements.user_id;
    if (!sel.value) { sel.setAttribute('aria-invalid', 'true'); sel.focus(); return; }
    await busy(e.submitter, async () => {
      await q(sb.from('project_members').insert({ project_id: project.id, user_id: sel.value, role: form.elements.role.value, can_manage_sprints: form.elements.sprints.checked }));
      toast(`Added ${nameOf(sel.value)} to ${project.name}.`); reload();
    });
  };
  view.changes.role = (el) => update(el, { role: el.value }, el.value === 'leader' ? `${nameOf(el.dataset.id)} now leads ${project.name}.` : `${nameOf(el.dataset.id)} is now a member.`);
  view.changes.sprints = (el) => update(el, { can_manage_sprints: el.checked }, el.checked ? `${nameOf(el.dataset.id)} can now manage sprints.` : `${nameOf(el.dataset.id)} can no longer manage sprints.`);
  view.actions.remove = (el) => {
    if (!confirm(`Remove ${nameOf(el.dataset.id)} from ${project.name}? Their work items become unassigned.`)) return;
    busy(el, async () => { await q(sb.from('project_members').delete().eq('project_id', project.id).eq('user_id', el.dataset.id)); toast(`Removed ${nameOf(el.dataset.id)}.`); reload(); });
  };
}

// ---------------------------------------------------------------- admin and account

async function viewAdmin(route, rid) {
  if (!state.me.is_admin) { main.innerHTML = errorView(new Error('Only the admin can open People and roles.'), false); return; }
  main.innerHTML = skeleton(6);
  const [memberships] = await Promise.all([q(sb.from('project_members').select('project_id, user_id, role, can_manage_sprints')), loadPeople(), loadProjects()]);
  if (rid !== renderId) return;
  const keyOf = new Map(state.projects.map((p) => [p.id, p.key]));
  const people = [...state.people.values()];
  main.innerHTML = `<div class="wrap page">
    <div class="page__head"><div><h1>People and roles</h1><p>Everyone who has signed up. Add people to a project from its Members tab.</p></div></div>
    <section class="section-block"><h2>Invite someone</h2>
      <p class="muted" style="margin-bottom:12px">Send this link. Once they sign up they appear below and in every project's member list.</p>
      <div class="copy-row"><label class="visually-hidden" for="signup-link">Sign-up link</label><input class="input" id="signup-link" readonly value="${esc(signupLink())}"><button class="btn" type="button" data-action="copy">Copy link</button></div>
    </section>
    <section class="section-block"><h2>${people.length} ${people.length === 1 ? 'person' : 'people'}</h2>
      <div class="table-wrap"><table class="table table--stack">
        <thead><tr><th>Name</th><th>Email</th><th>Joined</th><th>Projects and roles</th></tr></thead>
        <tbody>${people.map((p) => { const ms = memberships.filter((m) => m.user_id === p.id); return `<tr>
          <td class="cell-title"><span class="label__who">${avatar(p.id)}<span>${esc(p.display_name)}</span></span> ${p.is_admin ? '<span class="tag tag--admin">Admin</span>' : ''}</td>
          <td data-label="Email">${esc(p.email)}</td>
          <td data-label="Joined"><span class="mono">${esc(fmtDate(p.created_at))}</span></td>
          <td data-label="Projects">${ms.length ? ms.map((m) => `<a class="tag ${m.role === 'leader' ? 'tag--leader' : ''}" href="#/p/${encodeURIComponent(keyOf.get(m.project_id))}/members" style="text-decoration:none;margin:2px">${esc(keyOf.get(m.project_id))} ${m.role === 'leader' ? 'leader' : m.can_manage_sprints ? 'member, sprints' : 'member'}</a>`).join('') : '<span class="muted">No project yet</span>'}</td>
        </tr>`; }).join('')}</tbody></table></div>
    </section>
  </div>`;
  view.actions.copy = async (el) => {
    const input = main.querySelector('#signup-link');
    try { await navigator.clipboard.writeText(input.value); toast('Sign-up link copied.'); }
    catch { input.select(); toast('Select the link and copy it with Ctrl+C.', true); }
    void el;
  };
}

function viewAccount() {
  main.innerHTML = `<div class="wrap page">
    <div class="page__head"><div><h1>Account</h1><p>${esc(state.me.email)}${state.me.is_admin ? ', admin' : ''}</p></div></div>
    <section class="section-block"><h2>Your name</h2>
      <form class="stack" data-form="name" novalidate>
        <label class="field"><span>Shown on cards and member lists</span><input class="input" name="name" required maxlength="60" value="${esc(state.me.display_name)}" autocomplete="name"></label>
        <div><button class="btn btn--primary" type="submit">Save name</button></div>
      </form></section>
    <section class="section-block"><h2>Password</h2>
      <form class="stack" data-form="password" novalidate>
        <label class="field"><span>New password</span><input class="input" name="password" type="password" required minlength="8" autocomplete="new-password"><small class="help">At least 8 characters.</small></label>
        <div><button class="btn" type="submit">Change password</button></div>
      </form></section>
  </div>`;
  view.forms.name = async (form, e) => {
    const v = form.elements.name.value.trim();
    if (!v) { form.elements.name.setAttribute('aria-invalid', 'true'); form.elements.name.focus(); return; }
    await busy(e.submitter, async () => {
      await q(sb.from('profiles').update({ display_name: v }).eq('id', state.me.id));
      await boot(); renderTopbar({ section: 'account' }); toast('Saved your name.');
    });
  };
  view.forms.password = async (form, e) => {
    const el = form.elements.password;
    if (!el.checkValidity()) { el.setAttribute('aria-invalid', 'true'); el.focus(); toast('Use at least 8 characters.', true); return; }
    await busy(e.submitter, async () => { await q(sb.auth.updateUser({ password: el.value })); el.value = ''; toast('Password changed.'); });
  };
}

// ---------------------------------------------------------------- router

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, query = ''] = raw.split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  return { section: parts[0] || '', key: parts[1], page: parts[2] || 'board', params: new URLSearchParams(query), rerender: render };
}

const PUBLIC = { signin: viewSignin, signup: viewSignup, forgot: viewForgot };

async function render() {
  const rid = ++renderId;
  view.cleanup?.();
  view = { actions: {}, forms: {}, changes: {}, cleanup: null, drag: null };
  if (dialog.open) dialog.close();
  const route = parseRoute();

  if (route.section === 'reset') { renderTopbar(route); return viewReset(); }
  if (!state.session || !state.me) {
    if (!PUBLIC[route.section]) { location.replace('#/signin'); return; }
    renderTopbar(route);
    return PUBLIC[route.section]();
  }
  if (PUBLIC[route.section] || !route.section) { location.replace('#/projects'); return; }

  renderTopbar(route);
  window.scrollTo(0, 0);
  try {
    if (route.section === 'projects') return await viewProjects(route, rid);
    if (route.section === 'admin') return await viewAdmin(route, rid);
    if (route.section === 'account') return viewAccount();
    if (route.section === 'p' && route.key) {
      main.innerHTML = skeleton(6);
      const project = await loadProject(route.key);
      if (rid !== renderId) return;
      if (!project) {
        main.innerHTML = `<div class="wrap page"><div class="empty"><h1>No project called ${esc(route.key)}</h1><p>It may have been deleted, or you are not a member. The admin adds people to projects.</p><a class="btn" href="#/projects">See your projects</a></div></div>`;
        return;
      }
      const pages = { board: viewBoard, backlog: viewBacklog, sprints: viewSprints, members: viewMembers };
      return await (pages[route.page] || viewBoard)(route, rid, project);
    }
    main.innerHTML = `<div class="wrap page"><div class="empty"><h1>That page does not exist</h1><p>The link may be old.</p><a class="btn" href="#/projects">See your projects</a></div></div>`;
  } catch (e) {
    if (rid === renderId) { main.innerHTML = errorView(e); view.actions.retry = () => render(); }
  } finally {
    if (rid === renderId && document.activeElement === document.body) main.focus({ preventScroll: true });
  }
}

// One set of delegated listeners; each view fills `view.*` with its handlers.
main.addEventListener('click', (e) => { const el = e.target.closest('[data-action]'); if (el && main.contains(el)) view.actions[el.dataset.action]?.(el, e); });
main.addEventListener('submit', (e) => { const fn = view.forms[e.target.dataset.form]; if (fn) { e.preventDefault(); fn(e.target, e); } });
main.addEventListener('change', (e) => { const el = e.target.closest('[data-change]'); if (el) view.changes[el.dataset.change]?.(el, e); });
main.addEventListener('dragstart', (e) => view.drag?.start(e));
main.addEventListener('dragend', (e) => view.drag?.end(e));
main.addEventListener('dragover', (e) => view.drag?.over(e));
main.addEventListener('drop', (e) => view.drag?.drop(e));
window.addEventListener('hashchange', render);

// ---------------------------------------------------------------- start

async function start() {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    main.innerHTML = `<div class="notice"><h1>Connect Devboard to Supabase</h1>
      <p>Devboard keeps accounts and boards in a free Supabase project. Create one, run <code>supabase/schema.sql</code> in its SQL editor, then paste the project URL and anon key into <code>js/config.js</code>.</p>
      <p>The README in this repository walks through each step.</p></div>`;
    return;
  }
  sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { flowType: 'pkce', persistSession: true, detectSessionInUrl: true } });
  sb.auth.onAuthStateChange((event, session) => {
    state.session = session;
    if (event === 'PASSWORD_RECOVERY') setTimeout(() => { location.hash = '#/reset'; render(); });
    if (event === 'SIGNED_OUT') { state.me = null; setTimeout(() => { location.hash = '#/signin'; }); }
  });
  main.innerHTML = skeleton(3);
  const { data } = await sb.auth.getSession();
  state.session = data.session;
  const url = new URL(location.href);
  if (url.searchParams.has('code') || url.searchParams.has('error_description')) {
    const err = url.searchParams.get('error_description');
    history.replaceState(null, '', location.pathname + location.hash);
    if (err) toast(err, true);
    else if (!state.session) toast('Your email is confirmed. Sign in to continue.');
  }
  if (state.session) {
    try { await boot(); }
    catch (e) { main.innerHTML = errorView(e); view.actions.retry = () => location.reload(); return; }
  }
  render();
}

start();
