import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAuthMini } from "auth-mini-react-components";
import {
  clearCachedNotes,
  readCachedNotes,
  readCachedProfiles,
  writeCachedNotes,
  writeCachedProfiles,
} from "./user-info-cache.js";
import type {
  LinkitAttachment,
  LinkitConversation,
  LinkitMe,
  LinkitMessage,
  LinkitMessagePage,
  LinkitProfile,
  LinkitProfileUpdate,
  LinkitResolvedTheme,
  LinkitTheme,
  LinkitUserNote,
  LinkitUserSearchResult,
} from "./types.js";

export type LinkitProviderProps = {
  linkitBaseUrl: string;
  lang?: string;
  children: ReactNode;
};

type LinkitUserInfoCopy = {
  unknownUser: string;
  userInformation: string;
  profileUnavailable: string;
  directMessage: string;
  openingDirectMessage: string;
  signInToMessage: string;
  popupBlocked: string;
  privateNote: string;
  privateNotePlaceholder: string;
  editNote: string;
  cancelNote: string;
  savingNote: string;
  removeNote: string;
};

type LinkitUserInfoContextValue = {
  copy: LinkitUserInfoCopy;
  openDirectConversation: (userId: string, username: string) => Promise<void>;
  profiles: ReadonlyMap<string, LinkitProfile | null>;
  requestProfiles: (userIds: readonly string[]) => void;
  notesEnabled: boolean;
  notes: ReadonlyMap<string, LinkitUserNote | null>;
  requestNotes: (userIds: readonly string[]) => void;
  saveNote: (userId: string, name: string) => Promise<LinkitUserNote>;
  deleteNote: (userId: string) => Promise<void>;
};

const profileBatchDelayMs = 40;
const profileBatchSize = 100;
const userNoteBatchSize = 100;
const colorSchemeQuery = "(prefers-color-scheme: dark)";
const canUseDOM = typeof window !== "undefined";

// React warns when useLayoutEffect runs during server rendering. The provider
// renders on the server without a DOM (the effect is a no-op there) and applies
// the theme before the first paint on the client.
const useIsomorphicLayoutEffect = canUseDOM ? useLayoutEffect : useEffect;

/// The localStorage mirror of the signed-in profile's theme preference. It lets
/// a reload keep the last known theme before the profile request resolves.
export const linkitThemeStorageKey = "linkit.theme";

/// The localStorage mirror of the viewer's language preference. It keeps the
/// last chosen language across reloads and while signed out.
export const linkitLangStorageKey = "linkit.lang";

export type LinkitServerEvent =
  | { type: "message"; conversationId: string; message: LinkitMessage }
  | { type: "unread"; total: number }
  | { type: "refresh" }
  | { type: "sync" };

type UnreadTotal = { total: number };

export type LinkitContextValue = {
  /** Copy language: the viewer's stored preference wins over the `lang` prop fallback. */
  lang: string;
  /** The viewer's stored language priority list, for example ["zh-CN", "en-US"]; empty when unset. */
  languages: readonly string[];
  /** Persists a language preference to the signed-in profile (or local storage while signed out) and applies it immediately. */
  setLang: (lang: string) => Promise<void>;
  /** The viewer's stored theme preference: "system", "dark", or "light". */
  theme: LinkitTheme;
  /** The theme applied to the document right now: "dark" or "light". */
  resolvedTheme: LinkitResolvedTheme;
  /** Persists a theme preference to the signed-in profile and applies it immediately. */
  setTheme: (theme: LinkitTheme) => Promise<void>;
  linkitBaseUrl: string;
  myProfile: LinkitProfile | null;
  myProfileError: string | null;
  myProfileLoading: boolean;
  myUserId: string | null;
  unreadMessageCount: number;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  getMe: () => Promise<LinkitMe>;
  getProfile: (userId: string) => Promise<LinkitProfile>;
  updateProfile: (profile: LinkitProfileUpdate) => Promise<LinkitProfile>;
  refreshMyProfile: () => Promise<void>;
  refreshUnreadMessageCount: () => Promise<void>;
  saveMyProfile: (profile: LinkitProfileUpdate) => Promise<LinkitProfile>;
  signOut: () => Promise<void>;
  openLinkitInbox: () => void;
  upload: (file: File) => Promise<LinkitAttachment>;
  downloadAttachment: (attachmentId: string) => Promise<Blob>;
  searchUsers: (
    query: string,
    signal?: AbortSignal,
  ) => Promise<LinkitUserSearchResult[]>;
  openDirectConversation: (username: string) => Promise<LinkitConversation>;
  getConversation: (conversationId: string) => Promise<LinkitConversation>;
  listMessages: (
    conversationId: string,
    cursor?: { beforeCursor?: string; afterCursor?: string },
  ) => Promise<LinkitMessagePage>;
  sendMessage: (
    conversationId: string,
    input: { body: string; attachmentIds?: string[]; urgent?: boolean },
  ) => Promise<LinkitMessage>;
  markConversationRead: (conversationId: string) => Promise<void>;
  subscribeToEvents: (listener: (event: LinkitServerEvent) => void) => () => void;
  subscribeToConversationMessages: (
    conversationId: string,
    onMessage: (message: LinkitMessage) => void,
  ) => () => void;
};

const LinkitContext = createContext<LinkitContextValue | undefined>(undefined);
const LinkitUserInfoContext = createContext<LinkitUserInfoContextValue | undefined>(undefined);

export function LinkitProvider({
  linkitBaseUrl,
  lang = "en",
  children,
}: LinkitProviderProps) {
  let auth: ReturnType<typeof useAuthMini>;
  try {
    auth = useAuthMini();
  } catch {
    throw new Error("LinkitProvider must be rendered inside AuthMiniProvider.");
  }
  const baseUrl = normalizeBaseUrl(linkitBaseUrl);
  const [myProfile, setMyProfile] = useState<LinkitProfile | null>(null);
  const [myProfileError, setMyProfileError] = useState<string | null>(null);
  const [myProfileLoading, setMyProfileLoading] = useState(false);
  const [myUserId, setMyUserId] = useState<string | null>(null);
  const [unreadMessageCount, setUnreadMessageCount] = useState(0);
  const eventListenersRef = useRef(new Set<(event: LinkitServerEvent) => void>());
  const [profiles, setProfiles] = useState<Map<string, LinkitProfile | null>>(
    () => new Map(),
  );
  const [notes, setNotes] = useState<Map<string, LinkitUserNote | null>>(
    () => new Map(),
  );
  const profilesRef = useRef(profiles);
  const notesRef = useRef(notes);
  const pendingProfileIds = useRef(new Set<string>());
  const requestedProfileIds = useRef(new Set<string>());
  const pendingNoteIds = useRef(new Set<string>());
  const requestedNoteIds = useRef(new Set<string>());
  const noteRevisions = useRef(new Map<string, number>());
  const noteCacheGeneration = useRef(0);
  // IDs whose profile/note network attempt already finished during this page
  // session: cached and hydrated values revalidate once on demand, and every
  // attempt — success or failure — settles so a session never retries in a loop.
  const settledProfileIds = useRef(new Set<string>());
  const settledNoteIds = useRef(new Set<string>());
  const viewerUserIdRef = useRef<string | null>(null);
  // The "baseUrl|viewerUserId" identity whose persisted notes are already
  // merged, so a viewer switch or instance change re-reads before this holds.
  const hydratedNotesFor = useRef<string | null>(null);
  const profileBatchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const noteBatchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const storeProfiles = useCallback(
    (updates: ReadonlyMap<string, LinkitProfile | null>) => {
      const next = new Map(profilesRef.current);
      for (const [userId, profile] of updates) next.set(userId, profile);
      profilesRef.current = next;
      setProfiles(next);
    },
    [],
  );
  const storeNotes = useCallback(
    (updates: ReadonlyMap<string, LinkitUserNote | null>) => {
      const next = new Map(notesRef.current);
      for (const [userId, note] of updates) next.set(userId, note);
      notesRef.current = next;
      setNotes(next);
    },
    [],
  );
  const persistProfiles = useCallback(
    (updates: ReadonlyMap<string, LinkitProfile | null>) => {
      void writeCachedProfiles(baseUrl, updates);
    },
    [baseUrl],
  );
  const persistNotes = useCallback(
    (updates: ReadonlyMap<string, LinkitUserNote | null>) => {
      const viewer =
        viewerUserIdRef.current ??
        readViewerId(auth.sdk?.session.getState()?.accessToken);
      if (!viewer) return;
      void writeCachedNotes(baseUrl, viewer, updates);
    },
    [auth.sdk, baseUrl],
  );
  const clearNotes = useCallback(() => {
    if (noteBatchTimer.current) {
      clearTimeout(noteBatchTimer.current);
      noteBatchTimer.current = undefined;
    }
    pendingNoteIds.current.clear();
    requestedNoteIds.current.clear();
    noteRevisions.current.clear();
    settledNoteIds.current.clear();
    viewerUserIdRef.current = null;
    hydratedNotesFor.current = null;
    noteCacheGeneration.current += 1;
    const next = new Map<string, LinkitUserNote | null>();
    notesRef.current = next;
    setNotes(next);
  }, []);
  const requestRaw = useCallback(
    async (path: string, init: RequestInit = {}) => {
      const target = resolvePath(baseUrl, path);
      const send = async (forceRefresh: boolean) => {
        const session = auth.sdk?.session.getState();
        const token = forceRefresh
          ? (await auth.sdk?.session.refresh())?.accessToken
          : session?.accessToken;
        if (!token)
          throw new Error(
            "Linkit requires an authenticated Auth Mini session.",
          );
        const headers = new Headers(init.headers);
        headers.set("Authorization", `Bearer ${token}`);
        if (
          init.body &&
          !(init.body instanceof FormData) &&
          !headers.has("Content-Type")
        )
          headers.set("Content-Type", "application/json");
        return fetch(target, { ...init, headers });
      };
      let response = await send(false);
      if (response.status === 401) response = await send(true);
      if (!response.ok) throw await requestError(response);
      return response;
    },
    [auth.sdk, baseUrl],
  );
  const request = useCallback(
    async <T,>(path: string, init: RequestInit = {}) => {
      const response = await requestRaw(path, init);
      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    },
    [requestRaw],
  );
  const getProfile = useCallback(
    async (userId: string) => {
      const profile = await publicRequest<LinkitProfile>(
        baseUrl,
        `/api/public/profiles/${encodeURIComponent(userId)}`,
      );
      storeProfiles(new Map([[userId, profile]]));
      settledProfileIds.current.add(userId);
      persistProfiles(new Map([[userId, profile]]));
      return profile;
    },
    [baseUrl, persistProfiles, storeProfiles],
  );
  const clearProfiles = useCallback(() => {
    if (profileBatchTimer.current) {
      clearTimeout(profileBatchTimer.current);
      profileBatchTimer.current = undefined;
    }
    pendingProfileIds.current.clear();
    requestedProfileIds.current.clear();
    settledProfileIds.current.clear();
    const next = new Map<string, LinkitProfile | null>();
    profilesRef.current = next;
    setProfiles(next);
  }, []);
  const flushProfileBatch = useCallback(async () => {
    profileBatchTimer.current = undefined;
    const userIds = [...pendingProfileIds.current];
    pendingProfileIds.current.clear();
    if (!userIds.length) return;
    try {
      const profiles = (
        await Promise.all(
          Array.from(
            { length: Math.ceil(userIds.length / profileBatchSize) },
            (_, index) =>
              publicRequest<LinkitProfile[]>(
                baseUrl,
                "/api/public/profiles/batch",
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    user_ids: userIds.slice(
                      index * profileBatchSize,
                      (index + 1) * profileBatchSize,
                    ),
                  }),
                },
              ),
          ),
        )
      ).flat();
      const byUserId = new Map(profiles.map((profile) => [profile.user_id, profile]));
      const updates = new Map(
        userIds.map((userId) => [userId, byUserId.get(userId) ?? null]),
      );
      storeProfiles(updates);
      persistProfiles(updates);
    } catch {
      // Keep any value already known (for example a hydrated profile); only
      // never-seen IDs become unavailable. Every attempted ID still settles.
      const updates = new Map(
        userIds
          .filter((userId) => !profilesRef.current.has(userId))
          .map((userId) => [userId, null]),
      );
      if (updates.size) storeProfiles(updates);
    } finally {
      for (const userId of userIds) {
        requestedProfileIds.current.delete(userId);
        settledProfileIds.current.add(userId);
      }
    }
  }, [baseUrl, persistProfiles, storeProfiles]);
  const requestProfiles = useCallback(
    (userIds: readonly string[]) => {
      for (const userId of new Set(userIds)) {
        if (!userId || requestedProfileIds.current.has(userId) || settledProfileIds.current.has(userId)) continue;
        requestedProfileIds.current.add(userId);
        pendingProfileIds.current.add(userId);
      }
      if (!pendingProfileIds.current.size || profileBatchTimer.current) return;
      profileBatchTimer.current = setTimeout(() => {
        void flushProfileBatch();
      }, profileBatchDelayMs);
    },
    [flushProfileBatch],
  );
  const flushUserNoteBatch = useCallback(async () => {
    noteBatchTimer.current = undefined;
    const userIds = [...pendingNoteIds.current];
    pendingNoteIds.current.clear();
    if (!userIds.length) return;
    const generation = noteCacheGeneration.current;
    const revisions = new Map(
      userIds.map((userId) => [userId, noteRevisions.current.get(userId)]),
    );
    try {
      const notes = (
        await Promise.all(
          Array.from(
            { length: Math.ceil(userIds.length / userNoteBatchSize) },
            (_, index) =>
              request<LinkitUserNote[]>("/api/user-notes/batch", {
                method: "POST",
                body: JSON.stringify({
                  user_ids: userIds.slice(
                    index * userNoteBatchSize,
                    (index + 1) * userNoteBatchSize,
                  ),
                }),
              }),
          ),
        )
      ).flat();
      if (generation !== noteCacheGeneration.current) return;
      const byUserId = new Map(notes.map((note) => [note.user_id, note]));
      const updates = new Map<string, LinkitUserNote | null>();
      for (const userId of userIds) {
        if (noteRevisions.current.get(userId) === revisions.get(userId)) {
          updates.set(userId, byUserId.get(userId) ?? null);
        }
      }
      if (updates.size) {
        storeNotes(updates);
        persistNotes(updates);
      }
    } catch {
      if (generation === noteCacheGeneration.current) {
        // Keep any note already known (for example a hydrated note); only
        // never-seen IDs become known-missing. Every attempted ID still settles.
        const updates = new Map<string, LinkitUserNote | null>();
        for (const userId of userIds) {
          if (
            noteRevisions.current.get(userId) === revisions.get(userId) &&
            !notesRef.current.has(userId)
          ) {
            updates.set(userId, null);
          }
        }
        if (updates.size) storeNotes(updates);
      }
    } finally {
      for (const userId of userIds) {
        requestedNoteIds.current.delete(userId);
        if (generation === noteCacheGeneration.current)
          settledNoteIds.current.add(userId);
      }
    }
  }, [persistNotes, request, storeNotes]);
  const requestNotes = useCallback(
    (userIds: readonly string[]) => {
      if (!auth.isAuthenticated) return;
      for (const userId of new Set(userIds)) {
        if (!userId || requestedNoteIds.current.has(userId) || settledNoteIds.current.has(userId)) continue;
        requestedNoteIds.current.add(userId);
        pendingNoteIds.current.add(userId);
      }
      if (!pendingNoteIds.current.size || noteBatchTimer.current) return;
      noteBatchTimer.current = setTimeout(() => {
        void flushUserNoteBatch();
      }, profileBatchDelayMs);
    },
    [auth.isAuthenticated, flushUserNoteBatch],
  );
  const saveUserNote = useCallback(
    async (userId: string, name: string) => {
      const note = await request<LinkitUserNote>(
        `/api/user-notes/${encodeURIComponent(userId)}`,
        { method: "PUT", body: JSON.stringify({ name }) },
      );
      noteRevisions.current.set(
        userId,
        (noteRevisions.current.get(userId) ?? 0) + 1,
      );
      storeNotes(new Map([[userId, note]]));
      settledNoteIds.current.add(userId);
      persistNotes(new Map([[userId, note]]));
      return note;
    },
    [persistNotes, request, storeNotes],
  );
  const deleteUserNote = useCallback(
    async (userId: string) => {
      await request<void>(`/api/user-notes/${encodeURIComponent(userId)}`, {
        method: "DELETE",
      });
      noteRevisions.current.set(
        userId,
        (noteRevisions.current.get(userId) ?? 0) + 1,
      );
      storeNotes(new Map([[userId, null]]));
      settledNoteIds.current.add(userId);
      persistNotes(new Map([[userId, null]]));
    },
    [persistNotes, request, storeNotes],
  );
  useEffect(
    () => () => {
      if (profileBatchTimer.current) clearTimeout(profileBatchTimer.current);
      if (noteBatchTimer.current) clearTimeout(noteBatchTimer.current);
    },
    [],
  );
  // Warm the in-memory caches from IndexedDB so previously seen user info
  // renders before the network revalidates it. Values that arrive while a
  // request is in flight or after a fresh response are never overwritten.
  useEffect(() => {
    let disposed = false;
    void (async () => {
      const cached = await readCachedProfiles(baseUrl);
      if (disposed) return;
      const updates = new Map(
        [...cached].filter(([userId]) => !profilesRef.current.has(userId)),
      );
      if (updates.size) storeProfiles(updates);
    })();
    return () => {
      disposed = true;
    };
  }, [baseUrl, storeProfiles]);
  useEffect(() => {
    if (!auth.isAuthenticated) return;
    const viewer =
      viewerUserIdRef.current ??
      readViewerId(auth.sdk?.session.getState()?.accessToken);
    if (!viewer) return;
    viewerUserIdRef.current = viewer;
    const identity = `${baseUrl}|${viewer}`;
    if (hydratedNotesFor.current === identity) return;
    hydratedNotesFor.current = identity;
    const generation = noteCacheGeneration.current;
    void (async () => {
      const cached = await readCachedNotes(baseUrl, viewer);
      if (generation !== noteCacheGeneration.current) return;
      const updates = new Map(
        [...cached].filter(([userId]) => !notesRef.current.has(userId)),
      );
      if (updates.size) storeNotes(updates);
    })();
  }, [auth.isAuthenticated, auth.sdk, baseUrl, storeNotes]);
  const refreshMyProfile = useCallback(async () => {
    if (!auth.isAuthenticated) {
      setMyProfile(null);
      setMyProfileError(null);
      setMyProfileLoading(false);
      setMyUserId(null);
      return;
    }
    setMyProfileLoading(true);
    setMyProfileError(null);
    try {
      const me = await request<LinkitMe>("/api/me");
      setMyUserId(me.id);
      let publicProfile: LinkitProfile | null = null;
      try {
        publicProfile = await getProfile(me.id);
      } catch (cause) {
        if (status(cause) !== 404) setMyProfileError(message(cause));
      }
      const next = me.profile
        ? { ...me.profile, avatar_url: publicProfile?.avatar_url ?? null }
        : null;
      setMyProfile(next);
      storeProfiles(new Map([[me.id, next]]));
      settledProfileIds.current.add(me.id);
      persistProfiles(new Map([[me.id, next]]));
    } catch (cause) {
      setMyProfile(null);
      setMyProfileError(message(cause));
    } finally {
      setMyProfileLoading(false);
    }
  }, [auth.isAuthenticated, getProfile, persistProfiles, request, storeProfiles]);
  const refreshUnreadMessageCount = useCallback(async () => {
    if (!auth.isAuthenticated) {
      setUnreadMessageCount(0);
      return;
    }
    try {
      const { total } = await request<UnreadTotal>("/api/unread-count");
      setUnreadMessageCount(total);
    } catch {
      // RECOVERY: Retain the most recently confirmed count; the event stream's next frame or reconcile retries.
    }
  }, [auth.isAuthenticated, request]);
  const dispatchServerEvent = useCallback((event: LinkitServerEvent) => {
    if (event.type === "unread") setUnreadMessageCount(event.total);
    for (const listener of eventListenersRef.current) listener(event);
  }, []);
  const subscribeToEvents = useCallback(
    (listener: (event: LinkitServerEvent) => void) => {
      eventListenersRef.current.add(listener);
      return () => {
        eventListenersRef.current.delete(listener);
      };
    },
    [],
  );
  useEffect(() => {
    if (!auth.isAuthenticated) return;
    const controller = new AbortController();
    let disposed = false;
    const run = async () => {
      let failures = 0;
      while (!disposed) {
        try {
          const response = await requestRaw("/api/events", {
            signal: controller.signal,
          });
          if (!response.body)
            throw new Error("Linkit event stream is unavailable.");
          failures = 0;
          void refreshUnreadMessageCount();
          dispatchServerEvent({ type: "sync" });
          await readServerEvents(response.body, dispatchServerEvent);
        } catch {
          // RECOVERY: Reconnect with bounded backoff below; aborting the controller exits through `disposed`.
          if (disposed) return;
          void refreshUnreadMessageCount();
        }
        failures += 1;
        await sleep(reconnectDelay(failures));
      }
    };
    void run();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [auth.isAuthenticated, dispatchServerEvent, refreshUnreadMessageCount, requestRaw]);
  useEffect(() => {
    if (!auth.isAuthenticated) return;
    const reconcile = () => {
      if (document.visibilityState === "visible")
        void refreshUnreadMessageCount();
    };
    document.addEventListener("visibilitychange", reconcile);
    return () => document.removeEventListener("visibilitychange", reconcile);
  }, [auth.isAuthenticated, refreshUnreadMessageCount]);
  const saveMyProfile = useCallback(
    async (profile: LinkitProfileUpdate) => {
      setMyProfileError(null);
      const saved = await request<LinkitProfile>("/api/profile", {
        method: "PUT",
        body: JSON.stringify(profile),
      });
      let publicProfile: LinkitProfile | null = null;
      try {
        publicProfile = await getProfile(saved.user_id);
      } catch (cause) {
        if (status(cause) !== 404) setMyProfileError(message(cause));
      }
      const next = {
        ...saved,
        avatar_url: publicProfile?.avatar_url ?? null,
      };
      setMyProfile(next);
      setMyUserId(saved.user_id);
      storeProfiles(new Map([[saved.user_id, next]]));
      settledProfileIds.current.add(saved.user_id);
      persistProfiles(new Map([[saved.user_id, next]]));
      return next;
    },
    [getProfile, persistProfiles, request, storeProfiles],
  );
  const signOut = useCallback(async () => {
    const viewer =
      viewerUserIdRef.current ??
      readViewerId(auth.sdk?.session.getState()?.accessToken);
    await auth.signOut();
    clearProfiles();
    clearNotes();
    // Notes are private personalization, so sign-out drops them from disk.
    // Public profiles stay cached; they are readable without a session.
    if (viewer) void clearCachedNotes(baseUrl, viewer);
    setMyProfile(null);
    setMyProfileError(null);
    setMyProfileLoading(false);
    setMyUserId(null);
    setUnreadMessageCount(0);
  }, [auth, baseUrl, clearNotes, clearProfiles]);
  useEffect(() => {
    if (auth.isAuthenticated) return;
    clearProfiles();
    clearNotes();
    setMyProfile(null);
    setMyProfileError(null);
    setMyProfileLoading(false);
    setMyUserId(null);
    setUnreadMessageCount(0);
  }, [auth.isAuthenticated, clearNotes, clearProfiles]);
  const openLinkitInbox = useCallback(() => {
    window.open(linkitInboxUrl(baseUrl), "_blank", "noopener,noreferrer");
  }, [baseUrl]);
  const [systemDark, setSystemDark] = useState(
    () => canUseDOM && window.matchMedia(colorSchemeQuery).matches,
  );
  useEffect(() => {
    const media = window.matchMedia(colorSchemeQuery);
    const update = () => setSystemDark(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const [storedTheme, setStoredTheme] = useState(readStoredTheme);
  const profileTheme = myProfile ? parseLinkitTheme(myProfile.theme) : null;
  const theme = profileTheme ?? storedTheme ?? "system";
  const resolvedTheme: LinkitResolvedTheme =
    theme === "system" ? (systemDark ? "dark" : "light") : theme;
  // The document root is the one host surface this package owns: Tailwind's
  // class dark mode and color-scheme both key off it. Apply it in a layout
  // effect so the mirrored preference lands before the first paint.
  useIsomorphicLayoutEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", resolvedTheme === "dark");
    root.style.colorScheme = resolvedTheme;
  }, [resolvedTheme]);
  useEffect(() => {
    if (!profileTheme) return;
    writeStoredTheme(profileTheme);
    setStoredTheme(profileTheme);
  }, [profileTheme]);
  const setTheme = useCallback(
    async (next: LinkitTheme) => {
      const current = myProfile;
      if (!current)
        throw new Error(
          "A Linkit profile is required to save the theme preference.",
        );
      setMyProfile({ ...current, theme: next });
      try {
        await saveMyProfile({
          username: current.username,
          intro: current.intro ?? "",
          lang: current.lang ?? "",
          avatar_attachment_id: current.avatar_attachment_id ?? undefined,
          theme: next,
        });
      } catch (cause) {
        setMyProfile(current);
        throw cause;
      }
    },
    [myProfile, saveMyProfile],
  );
  const [storedLang, setStoredLang] = useState(readStoredLang);
  const profileLang = myProfile ? (myProfile.lang ?? "") : null;
  useEffect(() => {
    if (profileLang === null) return;
    writeStoredLang(profileLang);
    setStoredLang(profileLang);
  }, [profileLang]);
  const setLang = useCallback(
    async (next: string) => {
      const normalized = next.trim();
      if (!auth.isAuthenticated) {
        writeStoredLang(normalized);
        setStoredLang(normalized);
        return;
      }
      const current = myProfile;
      if (!current)
        throw new Error(
          "A Linkit profile is required to save the language preference.",
        );
      setMyProfile({ ...current, lang: normalized });
      try {
        await saveMyProfile({
          username: current.username,
          intro: current.intro ?? "",
          lang: normalized,
          avatar_attachment_id: current.avatar_attachment_id ?? undefined,
          theme: parseLinkitTheme(current.theme),
        });
      } catch (cause) {
        setMyProfile(current);
        throw cause;
      }
    },
    [auth.isAuthenticated, myProfile, saveMyProfile],
  );
  const rawLang = profileLang ?? storedLang ?? "";
  const languages = useMemo(() => parseLanguages(rawLang), [rawLang]);
  const effectiveLang = useMemo(
    () => firstSupportedLanguage(languages) ?? lang,
    [languages, lang],
  );
  const userInfoCopy = useMemo(() => userInfoLabels(effectiveLang), [effectiveLang]);
  // Addressing the target by user ID also opens direct messages with Bots, which may
  // have no profile username of their own.
  const openUserDirectConversation = useCallback(
    async (userId: string) => {
      if (!auth.isAuthenticated) throw new Error(userInfoCopy.signInToMessage);
      const conversationWindow = window.open("", "_blank");
      if (!conversationWindow) throw new Error(userInfoCopy.popupBlocked);
      conversationWindow.opener = null;
      try {
        const conversation = await request<LinkitConversation>(
          `/api/conversations/direct/${encodeURIComponent(userId)}`,
          { method: "POST" },
        );
        conversationWindow.location.replace(conversationUrl(baseUrl, conversation.id));
      } catch (cause) {
        conversationWindow.close();
        throw cause;
      }
    },
    [auth.isAuthenticated, baseUrl, request, userInfoCopy],
  );
  const value = useMemo<LinkitContextValue>(
    () => ({
      lang: effectiveLang,
      languages,
      setLang,
      theme,
      resolvedTheme,
      setTheme,
      linkitBaseUrl: baseUrl,
      myProfile,
      myProfileError,
      myProfileLoading,
      myUserId,
      unreadMessageCount,
      request,
      getMe: () => request<LinkitMe>("/api/me"),
      getProfile,
      updateProfile: saveMyProfile,
      refreshMyProfile,
      refreshUnreadMessageCount,
      saveMyProfile,
      signOut,
      openLinkitInbox,
      searchUsers: (query, signal) =>
        request<LinkitUserSearchResult[]>(
          `/api/users/search?query=${encodeURIComponent(query)}`,
          { signal },
        ),
      openDirectConversation: (username) =>
        request<LinkitConversation>(
          `/api/conversations/direct/${encodeURIComponent(username)}`,
          { method: "POST" },
        ),
      getConversation: (conversationId) =>
        request<LinkitConversation>(
          `/api/conversations/${encodeURIComponent(conversationId)}`,
        ),
      listMessages: (conversationId, cursor = {}) => {
        const params = new URLSearchParams();
        if (cursor.beforeCursor)
          params.set("before_cursor", cursor.beforeCursor);
        if (cursor.afterCursor) params.set("after_cursor", cursor.afterCursor);
        const query = params.size ? `?${params.toString()}` : "";
        return request<LinkitMessagePage>(
          `/api/conversations/${encodeURIComponent(conversationId)}/messages${query}`,
        );
      },
      sendMessage: (conversationId, input) =>
        request<LinkitMessage>(
          `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify({
              body: input.body,
              attachment_ids: input.attachmentIds ?? [],
              urgent: input.urgent ?? false,
            }),
          },
        ),
      markConversationRead: (conversationId) =>
        request<void>(
          `/api/conversations/${encodeURIComponent(conversationId)}/read`,
          { method: "POST" },
        ),
      subscribeToEvents,
      upload: (file) => {
        const form = new FormData();
        form.append("file", file);
        return request<LinkitAttachment>("/api/attachments", {
          method: "POST",
          body: form,
        });
      },
      downloadAttachment: async (attachmentId) =>
        (
          await requestRaw(
            `/api/attachments/${encodeURIComponent(attachmentId)}/content`,
          )
        ).blob(),
      subscribeToConversationMessages: (conversationId, onMessage) =>
        subscribeToEvents((event) => {
          if (event.type === "message" && event.conversationId === conversationId)
            onMessage(event.message);
        }),
    }),
    [
      baseUrl,
      effectiveLang,
      getProfile,
      languages,
      myProfile,
      myProfileError,
      myProfileLoading,
      myUserId,
      openLinkitInbox,
      refreshMyProfile,
      refreshUnreadMessageCount,
      request,
      requestRaw,
      resolvedTheme,
      saveMyProfile,
      setLang,
      setTheme,
      signOut,
      subscribeToEvents,
      theme,
      unreadMessageCount,
    ],
  );
  const userInfoValue = useMemo<LinkitUserInfoContextValue>(
    () => ({
      copy: userInfoCopy,
      openDirectConversation: openUserDirectConversation,
      profiles,
      requestProfiles,
      notesEnabled: auth.isAuthenticated,
      notes,
      requestNotes,
      saveNote: saveUserNote,
      deleteNote: deleteUserNote,
    }),
    [
      auth.isAuthenticated,
      deleteUserNote,
      notes,
      openUserDirectConversation,
      profiles,
      requestNotes,
      requestProfiles,
      saveUserNote,
      userInfoCopy,
    ],
  );
  return (
    <LinkitContext.Provider value={value}>
      <LinkitUserInfoContext.Provider value={userInfoValue}>
        {children}
      </LinkitUserInfoContext.Provider>
    </LinkitContext.Provider>
  );
}

export function useLinkit() {
  const value = useContext(LinkitContext);
  if (!value) throw new Error("useLinkit must be used within LinkitProvider.");
  return value;
}

export function useLinkitUserInfo(userId: string) {
  const value = useContext(LinkitUserInfoContext);
  if (!value) throw new Error("LinkitUserInfo must be used within LinkitProvider.");
  useEffect(() => {
    value.requestProfiles([userId]);
    value.requestNotes([userId]);
  }, [userId, value]);
  return {
    copy: value.copy,
    openDirectConversation: value.openDirectConversation,
    profile: value.profiles.get(userId) ?? null,
    loading: !value.profiles.has(userId),
    note: value.notes.get(userId) ?? null,
    noteLoading: value.notesEnabled && !value.notes.has(userId),
    notesEnabled: value.notesEnabled,
    saveNote: (name: string) => value.saveNote(userId, name),
    deleteNote: () => value.deleteNote(userId),
  };
}

/// Requests the private notes for a stable list of user IDs and returns the shared
/// provider cache, so callers can search or filter by the viewer's note names.
export function useLinkitUserNotes(userIds: readonly string[]) {
  const value = useContext(LinkitUserInfoContext);
  if (!value)
    throw new Error("useLinkitUserNotes must be used within LinkitProvider.");
  useEffect(() => {
    value.requestNotes(userIds);
  }, [value, userIds]);
  return value.notes;
}

function normalizeBaseUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("linkitBaseUrl must use HTTP(S).");
  url.pathname = url.pathname.replace(/\/$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function resolvePath(baseUrl: string, path: string) {
  if (!path.startsWith("/"))
    throw new Error("Linkit request paths must begin with '/'.");
  return new URL(path, `${baseUrl}/`).toString();
}

async function publicRequest<T>(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const target = resolvePath(baseUrl, path);
  const response = init ? await fetch(target, init) : await fetch(target);
  if (!response.ok)
    throw await requestError(response, "Linkit public request failed");
  return (await response.json()) as T;
}

export function parseLinkitTheme(value: string | null | undefined): LinkitTheme {
  return value === "dark" || value === "light" || value === "system"
    ? value
    : "system";
}

function readStoredTheme(): LinkitTheme | null {
  try {
    const value = window.localStorage.getItem(linkitThemeStorageKey);
    return value === "dark" || value === "light" || value === "system"
      ? value
      : null;
  } catch {
    // RECOVERY: Storage is unavailable (for example private browsing); follow the system scheme.
    return null;
  }
}

function writeStoredTheme(theme: LinkitTheme) {
  try {
    window.localStorage.setItem(linkitThemeStorageKey, theme);
  } catch {
    // RECOVERY: The theme still applies for this session; only cross-reload continuity is lost.
  }
}

function readStoredLang(): string | null {
  try {
    const value = window.localStorage.getItem(linkitLangStorageKey);
    return value && value.trim().length > 0 ? value.trim() : null;
  } catch {
    // RECOVERY: Storage is unavailable (for example private browsing); fall back to the provider lang prop.
    return null;
  }
}

function writeStoredLang(lang: string) {
  try {
    const normalized = lang.trim();
    if (normalized) window.localStorage.setItem(linkitLangStorageKey, normalized);
    else window.localStorage.removeItem(linkitLangStorageKey);
  } catch {
    // RECOVERY: The language still applies for this session; only cross-reload continuity is lost.
  }
}

/// Reads the Auth Mini subject — the Linkit user ID this session speaks as —
/// from the access token without verifying it, mirroring auth-mini-react-components.
function readViewerId(accessToken: string | null | undefined): string | null {
  const payload = accessToken?.split(".")[1];
  if (!payload) return null;
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const value: unknown = JSON.parse(atob(padded));
    if (!value || typeof value !== "object") return null;
    const subject = (value as { sub?: unknown }).sub;
    return typeof subject === "string" ? subject : null;
  } catch {
    return null;
  }
}

function parseLanguages(value: string | null | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((language) => language.trim())
    .filter((language) => language.length > 0);
}

function firstSupportedLanguage(languages: readonly string[]): string | undefined {
  return languages.find(
    (language) =>
      matchesLanguage(language, "zh") || matchesLanguage(language, "en"),
  );
}

function matchesLanguage(value: string, language: "zh" | "en") {
  const normalized = value.toLowerCase();
  return normalized === language || normalized.startsWith(`${language}-`);
}

function userInfoLabels(value: string): LinkitUserInfoCopy {
  if (value.toLowerCase() === "zh" || value.toLowerCase().startsWith("zh-")) {
    return {
      unknownUser: "未知用户",
      userInformation: "用户资料",
      profileUnavailable: "该用户的 Linkit 资料不可用。",
      directMessage: "私信",
      openingDirectMessage: "正在打开私信…",
      signInToMessage: "登录后才能发送私信。",
      popupBlocked: "浏览器阻止了 Linkit 私聊窗口。",
      privateNote: "私有备注",
      privateNotePlaceholder: "输入备注名",
      editNote: "编辑私有备注",
      cancelNote: "取消编辑备注",
      savingNote: "正在保存备注…",
      removeNote: "删除备注",
    };
  }
  return {
    unknownUser: "Unknown user",
    userInformation: "User information",
    profileUnavailable: "This user's Linkit profile is unavailable.",
    directMessage: "Message",
    openingDirectMessage: "Opening direct message…",
    signInToMessage: "Sign in to send a direct message.",
    popupBlocked: "Your browser blocked the Linkit conversation window.",
    privateNote: "Private note",
    privateNotePlaceholder: "Add a note",
    editNote: "Edit private note",
    cancelNote: "Cancel note editing",
    savingNote: "Saving note…",
    removeNote: "Remove note",
  };
}

function conversationUrl(linkitBaseUrl: string, conversationId: string) {
  const url = new URL(linkitBaseUrl);
  url.hash = `/conversations/${encodeURIComponent(conversationId)}`;
  return url.toString();
}

function linkitInboxUrl(linkitBaseUrl: string) {
  const url = new URL(linkitBaseUrl);
  url.hash = "/";
  return url.toString();
}

async function requestError(
  response: Response,
  fallback = "Linkit request failed",
) {
  const body = (await response.json().catch(() => undefined)) as
    { error?: { message?: string } } | undefined;
  return new Error(body?.error?.message ?? `${fallback} (${response.status}).`);
}

function status(cause: unknown): number | undefined {
  return typeof cause === "object" && cause !== null && "status" in cause
    && typeof cause.status === "number"
    ? cause.status
    : undefined;
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const reconnectBaseDelayMs = 1_000;
const reconnectMaxDelayMs = 30_000;

function reconnectDelay(failures: number) {
  return Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * 2 ** (failures - 1));
}

function sleep(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function toServerEvent(frame: string): LinkitServerEvent | null {
  let name = "";
  let data: string | undefined;
  for (const line of frame.split("\n")) {
    if (line.startsWith("event: ")) name = line.slice(7);
    else if (line.startsWith("data: ")) data = line.slice(6);
  }
  if (!data) return null;
  if (name === "message") {
    const payload = JSON.parse(data) as {
      conversation_id: string;
      message: LinkitMessage;
    };
    return {
      type: "message",
      conversationId: payload.conversation_id,
      message: payload.message,
    };
  }
  if (name === "unread")
    return { type: "unread", total: (JSON.parse(data) as UnreadTotal).total };
  if (name === "refresh") return { type: "refresh" };
  return null;
}

async function readServerEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: LinkitServerEvent) => void,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const next = await reader.read();
    if (next.done) return;
    buffer += decoder.decode(next.value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      const event = toServerEvent(frame);
      if (event) onEvent(event);
    }
  }
}
