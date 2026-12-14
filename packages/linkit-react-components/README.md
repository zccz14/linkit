# Linkit React Components

`linkit-react-components` provides small, reusable Linkit identity and profile controls for React applications. Every component must be rendered below `AuthMiniProvider → LinkitProvider`; the package reuses the outer Auth Mini session and never owns login callbacks, token refresh, passwords, cookies, or token audiences.

```tsx
<AuthMiniProvider
  authMiniBaseUrl="https://auth.ntnl.io"
  audiences={["app.example.com", "linkit.ntnl.io"]}
  autoRedirectToLogin={false}
>
  <LinkitProvider lang="zh-CN" linkitBaseUrl="https://linkit.ntnl.io">
    <LinkitMyInfo />
  </LinkitProvider>
</AuthMiniProvider>
```

## API

- `LinkitProvider` supplies authenticated Linkit requests, identity/profile methods, uploads, message/conversation reads and writes, member-authorized event subscriptions, and attachment downloads. It owns Auth Mini bearer use, the single refresh retry, the one shared Linkit event stream, and the debounced batch cache used by `LinkitUserInfo` — in memory plus a best-effort persistent stale-while-revalidate layer (see [Stale-while-revalidate user-info cache](#stale-while-revalidate-user-info-cache)); consuming applications never receive or persist a token. It also publishes the signed-in viewer's language and theme preferences through `useLinkit()`: `languages` is the stored priority list, `lang` is the effective copy language (see [Language preference](#language-preference)), and `theme`/`resolvedTheme`/`setTheme` own dark mode (see [Dark mode preference](#dark-mode-preference)).
- `useLinkit` reads that provider context.
- `useLinkitUserNotes` requests the private-note batch for a stable list of user IDs and returns the provider's shared note cache, so consumers can search and filter by the viewer's private note names.
- `LinkitAvatar` renders a fixed-size profile avatar from its public, versioned `avatar_url` through a native `<img src>`; the browser reuses that URL through its normal HTTP cache, and a same-size initial fallback appears if the image fails.
- `LinkitUserDisplay` renders a profile `username`; when the profile is unavailable it renders the localized unknown-user label and the complete source `user_id`.
- `LinkitConversationDisplay` renders a group or direct conversation identity.
- `LinkitMyInfo` renders the package-owned application-header language-switcher dropdown, theme-cycle action, Linkit inbox action with unread-message badge, account trigger, and Base UI dialog for username, intro, language preference, dark mode preference, avatar upload, UID copy, passkey registration, sign-in-method settings, and sign out. It accepts no props: language, profile state, unread count, navigation, save, and sign-out behavior are owned by `LinkitProvider` and available through `useLinkit`. The unread badge follows the provider's event stream and dedicated unread endpoint; the component itself performs no polling.
- `LinkitUserPicker` fuzzy-searches usernames, UUID-character `user_id` fragments and the viewer's private note names; candidate rows and selected members show the viewer's note name (when present), the username and the complete `user_id`, and the chosen `user_id` is written in controlled or uncontrolled form usage.
- `LinkitUserInfo` accepts only `userId` and optional `compact`. Its inline avatar, username, complete `user_id`, localized fixed copy, cached public profile lookup, private note, and Linkit direct-message action are owned by `LinkitProvider`. Multiple uncached IDs are deduplicated and fetched through debounced profile and private-note batches; previously seen values render immediately from the persistent cache while those batches revalidate them; a direct-message action always opens the corresponding Linkit conversation in a new window. A private note belongs only to the authenticated viewer, overrides the inline display name, remains available when the target has not initialized a Linkit profile, and is never included in public profile data.
- `LinkitEmbeddedConversation` mounts a complete member-authorized direct or group conversation for a specific `conversationId`: it loads history, supports earlier-message paging, receives new message events with a bounded polling fallback, renders attachments, and includes file upload, urgent-message and accessible message-compose controls. The component never accepts a token, user ID, or membership flag from its consumer.

## Embedded conversation

Use `LinkitEmbeddedConversation` when an authenticated host application needs to place one specific Linkit conversation directly in a task surface. The current Auth Mini session is used by `LinkitProvider`; server membership checks remain authoritative for both direct and group chats. A nonexistent or inaccessible conversation renders a localized unavailable state and does not expose any message data.

```tsx
<LinkitEmbeddedConversation
  conversationId="0d6d2b49-1d1f-4b92-ae53-47f0a7c2b613"
  lang="zh-CN"
/>
```

The component supports message history, earlier-message paging, event-driven updates with a five-second authenticated cursor fallback, file attachments, urgent messages, Enter-to-send, Shift+Enter line breaks, loading, empty, error, retry, and mobile layout states. It calls Linkit APIs only through the provider; do not proxy membership or send access tokens through component props. Import `linkit-react-components/styles.css` as usual.

## Events and unread state

While the outer Auth Mini session is authenticated, `LinkitProvider` keeps exactly one `GET /api/events` SSE connection per page and fans its events out to `subscribeToEvents(listener)` consumers. The stream carries three event kinds: `message` (a conversation message, also used by `subscribeToConversationMessages` and `LinkitEmbeddedConversation`), `unread` (the viewer's authoritative total unread count), and `refresh` (conversation list metadata such as group rename, deletion, or membership changes). The provider reconnects with bounded backoff, and it reconciles the unread total through `GET /api/unread-count` after every (re)connect and whenever the page becomes visible again; between reconciliations it trusts the last confirmed count or the latest `unread` event. Consumers therefore never poll `GET /api/conversations` to keep a badge current.

## Stale-while-revalidate user-info cache

`LinkitProvider` keeps `LinkitUserInfo` warm across page loads with a persistent stale-while-revalidate cache, while IndexedDB is available:

- **Stale reads first** — at mount, the provider prefills its in-memory caches from IndexedDB, so previously seen usernames, avatars, intros, and the viewer's private notes render before any network response instead of showing loading states.
- **Revalidate on demand** — each user info rendered in the page still issues the normal debounced batch for its IDs; fresh results replace the stale values and are written back to IndexedDB. Failed revalidations keep the cached values instead of degrading them.
- **Scoping and lifetime** — public profile records are keyed by Linkit instance; the viewer's private notes are keyed by instance and viewer and are deleted from disk on sign-out. Missing profiles and notes are remembered as "unavailable"/"no note" records so those states stay explicit.
- **Best-effort by design** — without IndexedDB (server rendering, private browsing modes, denied storage) reads return empty and writes are dropped; the provider falls back to its in-memory fetch-on-demand behavior with no consumer-visible API change.

The cache database is named `linkit-react-components.user-info`; consuming applications should leave it to the provider.

## Username and profile semantics

A Linkit username is the sole human-readable user identity. Linkit trims it before persistence, keeps SQLite `NOCASE` uniqueness semantics, permits Unicode and punctuation, and rejects empty, control-character, and over-80-character values. Consumers must render it as text and URL-encode it when it appears in a path or query.

`LinkitProfile` contains `user_id`, `username`, optional `avatar_url`, optional `intro`, optional `lang`, optional `theme`, optional `avatar_attachment_id`, and optional `updated_at`. There is no nickname or `display_name` field. `lang` is a comma-separated language priority list such as `zh-CN,en-US`; an empty string means the viewer has not set a preference. `theme` is one of `system` (default, follow the operating system), `dark`, or `light`. Both are private personalization: only the authenticated profile (`GET /api/me`, `PUT /api/profile`) carries them, and public profile data never includes them.

`LinkitUserNote` contains the target `user_id`, the viewer-owned `name`, and `updated_at`. It is read and written only by `LinkitProvider`'s authenticated user-info flow; applications must not proxy or persist another user's note data. The provider's own persistent cache keeps only the signed-in viewer's notes, keyed by viewer, and deletes them on sign-out.

## Language preference

The signed-in Linkit profile owns the language preference, so applications that embed the package do not need to render their own language switch. `LinkitMyInfo` edits the preference in two places: the header button bar exposes a language dropdown menu (automatic / 中文 / English) that saves immediately (or stores locally in `localStorage` under `linkit.lang` while signed out), and the profile dialog offers the same choices saved with the rest of the profile through `PUT /api/profile`.

- `useLinkit().languages` is the stored priority list, already split and trimmed, for example `["zh-CN", "en-US"]`; it is empty when the viewer is signed out or has not set a preference.
- `useLinkit().lang` is the effective copy language of the Linkit components themselves. A stored preference that starts with `zh` or `en` wins over the `lang` prop; otherwise the prop stays the fallback.
- `useLinkit().setLang(lang)` persists a language preference to the signed-in profile (or `localStorage` under `linkit.lang`, exported as `linkitLangStorageKey`, while signed out) and applies it immediately.

Consuming applications should react to `languages` and negotiate their own locale from it instead of rendering a separate language switch:

```tsx
const { languages } = useLinkit();
useEffect(() => {
  const next = negotiate(languages, supportedLocales); // undefined keeps the current locale
  if (next) setLocale(next);
}, [languages]);
```

Saves that omit `lang` keep the stored preference (older package versions do not send it); an explicit empty string clears it back to automatic. Once every consumer depends on `>=0.4.0`, the server can make `lang` a required field.

## Dark mode preference

The signed-in Linkit profile also owns the dark mode preference, so applications do not need their own theme storage or switch. `LinkitMyInfo` edits it in two places: the header button group cycles `system → dark → light → system` and saves immediately, and the profile dialog offers the same three choices as a form control saved with the rest of the profile. Applications that embed the package should delete local theme systems and let Linkit own the preference.

- `useLinkit().theme` is the stored preference: `"system"`, `"dark"`, or `"light"`.
- `useLinkit().resolvedTheme` is the theme applied right now: `"dark"` or `"light"`. Use it for theme-aware details such as a favicon or a toast surface.
- `useLinkit().setTheme(theme)` persists a preference to the profile and applies it immediately.
- `LinkitProvider` applies `resolvedTheme` to `document.documentElement` by toggling the `dark` class and setting `color-scheme`, and it follows `prefers-color-scheme` while the preference is `system`. That document-root class is the one host surface the package owns, because it is the integration contract for Tailwind's class-based dark mode.

The provider also mirrors the known preference to `localStorage` under `linkit.theme` (exported as `linkitThemeStorageKey`) so a reload starts from the last known theme even before the profile request resolves. Applications that want a flash-free first paint can inline the same read as a head script:

```html
<script>
  (function () {
    try {
      var choice = localStorage.getItem("linkit.theme");
      var dark = choice === "dark" || (choice !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
      document.documentElement.classList.toggle("dark", dark);
      document.documentElement.style.colorScheme = dark ? "dark" : "light";
    } catch (error) {}
  })();
</script>
```

Saves that omit `theme` keep the stored preference (older package versions do not send it). Once every consumer depends on `>=0.5.0`, the server can make `theme` a required field.

## Public data and CORS

`getProfile(userId)` reads the minimal public profile without sending a Bearer token. `LinkitUserInfo` uses `POST /api/public/profiles/batch` internally for debounced batches of up to 100 IDs; missing profiles are represented by their absence from the returned list and cached as unavailable. Public profile data contains `user_id`, `username`, the user-authored `intro`, and optional versioned public `avatar_url`; search data remains limited to `user_id`, `username`, and optional avatar URL. Neither response exposes attachment IDs, email, login methods, sessions, or security data. Authenticated API calls require an outer token whose `aud` includes `linkit.ntnl.io`; every Linkit route—public, authenticated, or unmatched—answers `Access-Control-Allow-Origin: *`, and CORS never enables credentials. The `LinkitUserInfo` direct-message action opens a protected Linkit conversation through `openDirectConversation(username)` and navigates a new Linkit window using only the returned conversation ID—no token is added to the URL.

When the outer Auth Mini session is authenticated, `LinkitUserInfo` separately batches its private notes through `POST /api/user-notes/batch`, then saves or deletes a note through the corresponding `/api/user-notes/{user_id}` route. The server derives the note owner exclusively from that Bearer identity; neither the SDK nor the API accepts an owner ID, and the target ID does not need a Linkit profile or local Linkit user row.

## Styles and dependencies

Import `linkit-react-components/styles.css`. That stylesheet includes the App Header, UserInfo, and UserPicker form/listbox states. The package uses public Base UI primitives and shadcn-style semantic slots, rather than importing a consumer application's private `@/components/ui` files. Peer dependencies are React, React DOM, `@base-ui/react`, `lucide-react`, and `auth-mini-react-components`.

### Portal layering contract

`LinkitUserInfo` renders its Base UI popover through `PopoverPrimitive.Portal` so it can escape local overflow clipping. The consuming application owns the document-level stacking context: apply `isolation: isolate` to the React mount root that calls `createRoot` (for the standard Vite mount, `#root`). Keep the application layer scale coherent—for example, ordinary content < popovers/menus < sticky UI < modal backdrop < dialog < toast.

```css
#root {
  isolation: isolate;
}
```

The package deliberately does **not** target `#root`, `body`, `html`, `:root`, or any host application root from CSS, and it deliberately assigns no elevated `z-index` to `.linkit-user-info__popup`, so consumer dialogs, sheets, and toast layers remain authoritative. The single intentional exception is runtime: `LinkitProvider` toggles `dark` and `color-scheme` on `document.documentElement` to apply the viewer's theme preference (see [Dark mode preference](#dark-mode-preference)).

## User picker selection modes

`LinkitUserPicker` owns the authenticated Linkit lookup UI: it keeps the 180ms debounce, cancels obsolete searches, accepts username, UUID-character `user_id` and private-note fragments, returns at most the results enforced by Linkit, and renders every candidate and selected member with the viewer's note name (when present), the username and the complete `user_id`. Consumers must not recreate that search UI locally.

Single selection is retained as the compatibility surface for existing Linkit, 1Exchange, and OpenAI-LB consumers. It supports controlled `value` or legacy uncontrolled `defaultValue`, with `onValueChange(userId, user)`. The owner is Linkit React Components; removal requires consumer migration, a major-version plan, package regression tests, and consumer builds.

```tsx
<LinkitUserPicker
  name="investor_id"
  value={investorId}
  onValueChange={(userId, user) => setInvestorId(userId)}
/>
```

Multi selection is controlled-first. Pass `multiple`, a `string[]` of selected Linkit user IDs, and `onValueChange`. The picker deduplicates IDs while preserving selection order; it displays readable username chips, supports individual removal, clear-all, and Backspace removal, and excludes already selected results. With `name`, it emits one hidden input per selected ID so normal form submission preserves the ordered values.

```tsx
<LinkitUserPicker
  multiple
  name="member_ids"
  value={memberIds}
  onValueChange={(userIds, users) => setMemberIds(userIds)}
  label="Members"
  lang="en"
/>
```

The `users` callback argument contains the selected search records known to the picker. Server APIs must accept and authorize IDs independently: clients cannot treat picker output as permission to add a user, and selected chips intentionally do not expose raw IDs as ordinary visual identity.
