import { useAuthMini } from "auth-mini-react-components";
import { Avatar as AvatarPrimitive } from "@base-ui/react/avatar";
import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { Select as SelectPrimitive } from "@base-ui/react/select";
import { Separator as SeparatorPrimitive } from "@base-ui/react/separator";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  KeyRoundIcon,
  LanguagesIcon,
  LoaderCircleIcon,
  LogOutIcon,
  MessageCircleIcon,
  MonitorIcon,
  MoonIcon,
  SettingsIcon,
  SunIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { parseLinkitTheme, useLinkit } from "./linkit-provider.js";
import type { LinkitProfile, LinkitTheme } from "./types.js";

type LinkitMyInfoLabels = {
  account: string;
  checking: string;
  signIn: string;
  inbox: string;
  unreadMessages: string;
  close: string;
  profile: string;
  profileDescription: string;
  avatar: string;
  uploadAvatar: string;
  username: string;
  intro: string;
  language: string;
  languageAuto: string;
  theme: string;
  themeSystem: string;
  themeDark: string;
  themeLight: string;
  uid: string;
  copyUid: string;
  copied: string;
  copyFailed: string;
  save: string;
  saving: string;
  saved: string;
  profileUnavailable: string;
  uploadImageError: string;
  security: string;
  securityDescription: string;
  addPasskey: string;
  manageSignInMethods: string;
  signOut: string;
  signingOut: string;
};

const labelsByLanguage: Record<"en" | "zh", LinkitMyInfoLabels> = {
  en: {
    account: "Account",
    checking: "Checking session…",
    signIn: "Sign in",
    inbox: "Open Linkit messages",
    unreadMessages: "unread messages",
    close: "Close",
    profile: "Profile",
    profileDescription: "This profile is shown to people who find you through Linkit.",
    avatar: "Avatar",
    uploadAvatar: "Upload image",
    username: "Username",
    intro: "Introduction",
    language: "Language",
    languageAuto: "Automatic (follow browser)",
    theme: "Dark mode",
    themeSystem: "Follow system (default)",
    themeDark: "Always dark",
    themeLight: "Always light",
    uid: "UID",
    copyUid: "Copy UID",
    copied: "UID copied.",
    copyFailed: "Couldn't copy the UID. Select and copy it manually.",
    save: "Save profile",
    saving: "Saving profile…",
    saved: "Profile saved.",
    profileUnavailable: "Your Linkit profile isn't available yet. Add your details and save to create it.",
    uploadImageError: "Choose an image file for your avatar.",
    security: "Account security",
    securityDescription: "Manage passkeys and sign-in methods with Auth Mini.",
    addPasskey: "Add passkey",
    manageSignInMethods: "Manage sign-in methods",
    signOut: "Sign out",
    signingOut: "Signing out…",
  },
  zh: {
    account: "账户",
    checking: "正在检查登录状态…",
    signIn: "登录",
    inbox: "打开 Linkit 消息",
    unreadMessages: "条未读消息",
    close: "关闭",
    profile: "个人资料",
    profileDescription: "这份资料会展示给通过 Linkit 找到你的人。",
    avatar: "头像",
    uploadAvatar: "上传图片",
    username: "用户名",
    intro: "个人介绍",
    language: "语言",
    languageAuto: "自动（跟随浏览器）",
    theme: "暗黑模式",
    themeSystem: "跟随系统（默认）",
    themeDark: "始终暗黑",
    themeLight: "始终明亮",
    uid: "UID",
    copyUid: "复制 UID",
    copied: "UID 已复制。",
    copyFailed: "无法复制 UID。请手动选择并复制。",
    save: "保存资料",
    saving: "正在保存资料…",
    saved: "个人资料已保存。",
    profileUnavailable: "你的 Linkit 资料尚不可用。填写资料并保存即可创建。",
    uploadImageError: "请为头像选择图片文件。",
    security: "账户与安全",
    securityDescription: "使用 Auth Mini 管理通行密钥和登录方式。",
    addPasskey: "添加通行密钥",
    manageSignInMethods: "管理登录方式",
    signOut: "退出登录",
    signingOut: "正在退出登录…",
  },
};

type Editor = { username: string; intro: string; lang: string; theme: LinkitTheme; avatarAttachmentId: string };

export function LinkitMyInfo() {
  const auth = useAuthMini();
  const {
    lang,
    languages,
    myProfile: profile,
    setLang,
    setTheme,
    myProfileError,
    myProfileLoading: loading,
    myUserId: userId,
    unreadMessageCount,
    theme,
    refreshMyProfile,
    saveMyProfile,
    signOut: signOutFromLinkit,
    openLinkitInbox,
    upload,
  } = useLinkit();
  const labels = labelsByLanguage[languageKey(lang)];
  const fileRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [editor, setEditor] = useState<Editor>(emptyEditor);
  const [saving, setSaving] = useState(false);
  const [savingLang, setSavingLang] = useState(false);
  const [savingTheme, setSavingTheme] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const uid = profile?.user_id ?? userId;
  const selectedLang = firstLanguageTag(auth.isAuthenticated ? (profile?.lang ?? "") : (languages[0] ?? ""));

  useEffect(() => {
    if (!auth.isAuthenticated) {
      setOpen(false);
      setEditor(emptyEditor());
      setAvatarPreview(null);
    }
  }, [auth.isAuthenticated]);

  useEffect(() => {
    void refreshMyProfile();
  }, [refreshMyProfile]);

  useEffect(() => {
    setEditor(toEditor(profile));
  }, [profile]);

  useEffect(() => () => {
    if (avatarPreview?.startsWith("blob:")) URL.revokeObjectURL(avatarPreview);
  }, [avatarPreview]);

  const dirty = !profile
    ? Boolean(editor.username || editor.intro || editor.lang || editor.theme !== "system" || editor.avatarAttachmentId)
    : editor.username !== profile.username
      || editor.intro !== (profile.intro ?? "")
      || editor.lang !== (profile.lang ?? "")
      || editor.theme !== parseLinkitTheme(profile.theme)
      || editor.avatarAttachmentId !== (profile.avatar_attachment_id ?? "");

  async function chooseAvatar(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError(labels.uploadImageError);
      return;
    }
    setError(null);
    try {
      const attachment = await upload(file);
      if (!attachment.media_type.startsWith("image/")) throw new Error(labels.uploadImageError);
      if (avatarPreview?.startsWith("blob:")) URL.revokeObjectURL(avatarPreview);
      setAvatarPreview(URL.createObjectURL(file));
      setEditor((current) => ({ ...current, avatarAttachmentId: attachment.id }));
    } catch (cause) {
      setError(message(cause));
    }
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      const saved = await saveMyProfile({
        username: editor.username.trim(),
        intro: editor.intro.trim(),
        lang: editor.lang,
        theme: editor.theme,
        avatar_attachment_id: editor.avatarAttachmentId || undefined,
      });
      setEditor(toEditor(saved));
      setAvatarPreview(null);
      setNotice(labels.saved);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setSaving(false);
    }
  }

  async function copyUid() {
    if (!uid) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(uid);
      setNotice(labels.copied);
    } catch {
      setError(labels.copyFailed);
    }
  }

  async function signOut() {
    setSigningOut(true);
    setError(null);
    try {
      await signOutFromLinkit();
      setOpen(false);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setSigningOut(false);
    }
  }

  async function changeLanguage(next: string) {
    if (next === selectedLang) return;
    setError(null);
    setNotice(null);
    setSavingLang(true);
    try {
      await setLang(next);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setSavingLang(false);
    }
  }

  async function cycleTheme() {
    setError(null);
    setNotice(null);
    setSavingTheme(true);
    try {
      await setTheme(nextTheme(theme));
    } catch (cause) {
      setError(message(cause));
    } finally {
      setSavingTheme(false);
    }
  }

  if (!auth.isReady) return <span aria-live="polite" className="linkit-my-info linkit-my-info--checking">{labels.checking}</span>;
  if (!auth.isAuthenticated) {
    return <div className="linkit-my-info">
      <LanguageButton disabled={savingLang} labels={labels} onChange={(next) => void changeLanguage(next)} value={selectedLang} />
      <ButtonPrimitive className="linkit-my-info__sign-in" type="button" onClick={auth.signIn}>{labels.signIn}</ButtonPrimitive>
    </div>;
  }

  const username = profile?.username?.trim() || labels.account;
  const avatarProfile = avatarPreview ? { username, avatar_url: avatarPreview } : profile;
  const securityUrl = authMiniSecurityUrl(auth.authMiniBaseUrl);
  const unreadLabel = unreadMessageCount > 99 ? "99+" : String(unreadMessageCount);
  const inboxLabel = unreadMessageCount > 0 ? `${labels.inbox} (${unreadLabel} ${labels.unreadMessages})` : labels.inbox;
  return <div className="linkit-my-info">
    <LanguageButton disabled={!profile || savingLang} labels={labels} onChange={(next) => void changeLanguage(next)} value={selectedLang} />
    <ThemeButton disabled={!profile || savingTheme} labels={labels} onCycle={() => void cycleTheme()} theme={theme} />
    <ButtonPrimitive aria-label={inboxLabel} className="linkit-my-info__inbox" type="button" onClick={openLinkitInbox}>
      <MessageCircleIcon aria-hidden="true" />
      {unreadMessageCount > 0 ? <span aria-hidden="true" className="linkit-my-info__unread-badge">{unreadLabel}</span> : null}
    </ButtonPrimitive>
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Trigger render={<ButtonPrimitive aria-haspopup="dialog" className="linkit-my-info__account" type="button" />}>
        <HeaderAvatar profile={avatarProfile} label={username} />
        <span className="linkit-my-info__name">{username}</span>
      </DialogPrimitive.Trigger>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="linkit-my-info__backdrop" />
        <DialogPrimitive.Popup aria-describedby={descriptionId} aria-labelledby={titleId} className="linkit-my-info__dialog">
          <header className="linkit-my-info__dialog-header">
            <div className="linkit-my-info__dialog-heading">
              <DialogPrimitive.Title id={titleId}>{labels.account}</DialogPrimitive.Title>
              <DialogPrimitive.Description id={descriptionId}>{labels.profileDescription}</DialogPrimitive.Description>
            </div>
            <DialogPrimitive.Close render={<ButtonPrimitive aria-label={labels.close} className="linkit-my-info__icon-button" type="button" />}>
              <XIcon />
            </DialogPrimitive.Close>
          </header>
          <form aria-busy={saving} className="linkit-my-info__form" onSubmit={(event) => void saveProfile(event)}>
            <div className="linkit-my-info__body">
              {loading && !profile ? <LoadingSkeleton labels={labels} /> : null}
              {!loading && !profile ? <Alert>{labels.profileUnavailable}</Alert> : null}
              {error || myProfileError || auth.error ? <Alert variant="destructive">{error ?? myProfileError ?? auth.error?.message}</Alert> : null}
              {notice ? <Alert variant="success"><CheckIcon />{notice}</Alert> : null}
              <section aria-labelledby={`${titleId}-profile`} className="linkit-my-info__section">
                <h3 id={`${titleId}-profile`}>{labels.profile}</h3>
                <div className="linkit-my-info__identity-row">
                  <div className="linkit-my-info__avatar-control">
                    <HeaderAvatar profile={avatarProfile} label={username} size="lg" />
                    <input accept="image/*" aria-label={labels.avatar} className="linkit-my-info__visually-hidden" ref={fileRef} type="file" onChange={(event) => void chooseAvatar(event)} />
                  </div>
                  <div className="linkit-my-info__field linkit-my-info__username-field">
                    <div className="linkit-my-info__field-header">
                      <label htmlFor={`${titleId}-username`}>{labels.username}</label>
                      <ButtonPrimitive className="linkit-my-info__button linkit-my-info__button--outline linkit-my-info__button--compact" type="button" onClick={() => fileRef.current?.click()}>
                        <UploadIcon data-icon="inline-start" />{labels.uploadAvatar}
                      </ButtonPrimitive>
                    </div>
                    <input autoComplete="username" id={`${titleId}-username`} maxLength={80} required value={editor.username} onChange={(event) => setEditor((current) => ({ ...current, username: event.target.value }))} />
                  </div>
                </div>
                <label className="linkit-my-info__field" htmlFor={`${titleId}-intro`}>
                  <span>{labels.intro}</span>
                  <textarea id={`${titleId}-intro`} maxLength={280} rows={2} value={editor.intro} onChange={(event) => setEditor((current) => ({ ...current, intro: event.target.value }))} />
                </label>
                <div className="linkit-my-info__prefs-grid">
                  <LanguageSelect autoLabel={labels.languageAuto} id={`${titleId}-language`} label={labels.language} onChange={(next) => setEditor((current) => ({ ...current, lang: next }))} value={editor.lang} />
                  <ThemeSelect id={`${titleId}-theme`} label={labels.theme} onChange={(next) => setEditor((current) => ({ ...current, theme: next }))} options={{ system: labels.themeSystem, dark: labels.themeDark, light: labels.themeLight }} value={editor.theme} />
                </div>
              </section>
              <SeparatorPrimitive className="linkit-my-info__separator" />
              <section aria-labelledby={`${titleId}-security`} className="linkit-my-info__section">
                <div className="linkit-my-info__section-header">
                  <h3 id={`${titleId}-security`}>{labels.security}</h3>
                  <p>{labels.securityDescription}</p>
                </div>
                <div className="linkit-my-info__uid">
                  <span>{labels.uid}</span>
                  <code>{uid ?? "—"}</code>
                  <ButtonPrimitive aria-label={labels.copyUid} className="linkit-my-info__icon-button linkit-my-info__icon-button--sm" disabled={!uid} title={labels.copyUid} type="button" onClick={() => void copyUid()}>
                    <CopyIcon />
                  </ButtonPrimitive>
                </div>
                <div className="linkit-my-info__security-actions">
                  <ButtonPrimitive className="linkit-my-info__button linkit-my-info__button--outline" type="button" onClick={() => auth.openPasskeyRegistrationPage()}>
                    <KeyRoundIcon data-icon="inline-start" />{labels.addPasskey}
                  </ButtonPrimitive>
                  <a className="linkit-my-info__button linkit-my-info__button--outline" href={securityUrl} rel="noreferrer" target="_blank">
                    <SettingsIcon data-icon="inline-start" />{labels.manageSignInMethods}
                  </a>
                </div>
              </section>
            </div>
            <footer className="linkit-my-info__footer">
              <ButtonPrimitive className="linkit-my-info__button" disabled={saving || !dirty} type="submit">
                {saving ? <><LoaderCircleIcon className="linkit-my-info__spinner" data-icon="inline-start" />{labels.saving}</> : labels.save}
              </ButtonPrimitive>
              <ButtonPrimitive className="linkit-my-info__button linkit-my-info__button--destructive" disabled={signingOut} type="button" onClick={() => void signOut()}>
                {signingOut ? <><LoaderCircleIcon className="linkit-my-info__spinner" data-icon="inline-start" />{labels.signingOut}</> : <><LogOutIcon data-icon="inline-start" />{labels.signOut}</>}
              </ButtonPrimitive>
            </footer>
          </form>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  </div>;
}

function HeaderAvatar({ profile, label, size = "sm" }: { profile: Pick<LinkitProfile, "username" | "avatar_url"> | null | undefined; label: string; size?: "sm" | "lg" }) {
  return <AvatarPrimitive.Root className="linkit-my-info__avatar" data-size={size}>
    {profile?.avatar_url ? <AvatarPrimitive.Image alt="" className="linkit-my-info__avatar-image" src={profile.avatar_url} /> : null}
    <AvatarPrimitive.Fallback className="linkit-my-info__avatar-fallback">{Array.from(label)[0]?.toLocaleUpperCase() ?? "?"}</AvatarPrimitive.Fallback>
  </AvatarPrimitive.Root>;
}

function LanguageButton({ labels, value, disabled, onChange }: { labels: LinkitMyInfoLabels; value: string; disabled: boolean; onChange: (lang: string) => void }) {
  const selected = firstLanguageTag(value);
  const items = languageItems(labels.languageAuto, selected);
  const activeName = items[selected] ?? labels.languageAuto;
  const label = `${labels.language}: ${activeName}`;
  return <MenuPrimitive.Root>
    <MenuPrimitive.Trigger disabled={disabled} render={<ButtonPrimitive aria-label={label} className="linkit-my-info__language" title={label} type="button" />}>
      <LanguagesIcon aria-hidden="true" />
    </MenuPrimitive.Trigger>
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner align="end" className="linkit-my-info__menu-positioner" sideOffset={6}>
        <MenuPrimitive.Popup className="linkit-my-info__menu-popup">
          <MenuPrimitive.Group>
            <MenuPrimitive.GroupLabel className="linkit-my-info__menu-label">{labels.language}</MenuPrimitive.GroupLabel>
            <MenuPrimitive.RadioGroup onValueChange={(next) => onChange(String(next))} value={selected}>
              {Object.entries(items).map(([option, text]) => <MenuPrimitive.RadioItem className="linkit-my-info__menu-item" closeOnClick key={option} value={option}>
                <span>{text}</span>
                <MenuPrimitive.RadioItemIndicator className="linkit-my-info__menu-indicator"><CheckIcon aria-hidden="true" /></MenuPrimitive.RadioItemIndicator>
              </MenuPrimitive.RadioItem>)}
            </MenuPrimitive.RadioGroup>
          </MenuPrimitive.Group>
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  </MenuPrimitive.Root>;
}

function ThemeButton({ labels, theme, disabled, onCycle }: { labels: LinkitMyInfoLabels; theme: LinkitTheme; disabled: boolean; onCycle: () => void }) {
  const ActiveIcon = theme === "dark" ? MoonIcon : theme === "light" ? SunIcon : MonitorIcon;
  const name = theme === "dark" ? labels.themeDark : theme === "light" ? labels.themeLight : labels.themeSystem;
  const label = `${labels.theme}: ${name}`;
  return <ButtonPrimitive aria-label={label} className="linkit-my-info__theme" disabled={disabled} title={label} type="button" onClick={onCycle}><ActiveIcon aria-hidden="true" /></ButtonPrimitive>;
}

function LoadingSkeleton({ labels }: { labels: LinkitMyInfoLabels }) {
  return <div aria-label={labels.checking} aria-live="polite" className="linkit-my-info__skeletons" role="status"><span /><span /><span /></div>;
}

function Alert({ children, variant = "default" }: { children: React.ReactNode; variant?: "default" | "destructive" | "success" }) {
  return <div className="linkit-my-info__alert" data-variant={variant} role={variant === "destructive" ? "alert" : "status"}>{children}</div>;
}

const languageNames: Record<string, string> = { "zh-CN": "中文", en: "English" };

function languageItems(autoLabel: string, selected: string): Record<string, string> {
  const custom = selected && !(selected in languageNames) ? selected : "";
  const items: Record<string, string> = { "": autoLabel, ...languageNames };
  if (custom) items[custom] = custom;
  return items;
}

function SelectField({ id, label, items, value, onChange }: { id: string; label: string; items: Record<string, string>; value: string; onChange: (value: string) => void }) {
  return <div className="linkit-my-info__field">
    <span id={`${id}-label`}>{label}</span>
    <SelectPrimitive.Root items={items} onValueChange={(next) => onChange(next ?? "")} value={value}>
      <SelectPrimitive.Trigger aria-labelledby={`${id}-label`} className="linkit-my-info__select" id={id}>
        <span className="linkit-my-info__select-value"><SelectPrimitive.Value /></span>
        <SelectPrimitive.Icon className="linkit-my-info__select-icon"><ChevronDownIcon /></SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Positioner className="linkit-my-info__select-positioner" sideOffset={4}>
          <SelectPrimitive.Popup className="linkit-my-info__select-popup">
            {Object.entries(items).map(([option, text]) => <SelectPrimitive.Item className="linkit-my-info__select-item" key={option} value={option}>
              <SelectPrimitive.ItemText>{text}</SelectPrimitive.ItemText>
              <SelectPrimitive.ItemIndicator className="linkit-my-info__select-indicator"><CheckIcon /></SelectPrimitive.ItemIndicator>
            </SelectPrimitive.Item>)}
          </SelectPrimitive.Popup>
        </SelectPrimitive.Positioner>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  </div>;
}

function LanguageSelect({ id, label, autoLabel, value, onChange }: { id: string; label: string; autoLabel: string; value: string; onChange: (lang: string) => void }) {
  const selected = firstLanguageTag(value);
  return <SelectField id={id} items={languageItems(autoLabel, selected)} label={label} onChange={onChange} value={selected} />;
}

function ThemeSelect({ id, label, options, value, onChange }: { id: string; label: string; options: Record<LinkitTheme, string>; value: LinkitTheme; onChange: (theme: LinkitTheme) => void }) {
  return <SelectField id={id} items={options} label={label} onChange={(next) => onChange(parseLinkitTheme(next))} value={value} />;
}

function firstLanguageTag(value: string): string {
  const [tag] = value.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  return tag ?? "";
}

function nextTheme(theme: LinkitTheme): LinkitTheme { return theme === "system" ? "dark" : theme === "dark" ? "light" : "system"; }
function emptyEditor(): Editor { return { username: "", intro: "", lang: "", theme: "system", avatarAttachmentId: "" }; }
function toEditor(profile: LinkitProfile | null): Editor { return { username: profile?.username ?? "", intro: profile?.intro ?? "", lang: profile?.lang ?? "", theme: parseLinkitTheme(profile?.theme), avatarAttachmentId: profile?.avatar_attachment_id ?? "" }; }
function languageKey(lang: string): "en" | "zh" { const normalized = lang.toLowerCase(); return normalized === "zh" || normalized.startsWith("zh-") ? "zh" : "en"; }
function authMiniSecurityUrl(authMiniBaseUrl: string) { const url = new URL("/web/", authMiniBaseUrl); url.hash = "/"; return url.toString(); }
function message(cause: unknown): string { return cause instanceof Error ? cause.message : String(cause); }
