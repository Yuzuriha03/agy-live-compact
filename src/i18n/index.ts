import { EN_MESSAGES, type LocaleMessages } from "./en.js";
import { linuxMessages } from "./linux.js";
import { LOCALES_GROUP_1 } from "./locales/group1.js";
import { LOCALES_GROUP_2 } from "./locales/group2.js";
import { LOCALES_GROUP_3 } from "./locales/group3.js";
import { LOCALES_GROUP_4 } from "./locales/group4.js";
import { LOCALES_GROUP_5 } from "./locales/group5.js";
import { LOCALES_GROUP_6 } from "./locales/group6.js";

// Match Workers Monitor's language picker, including order and native names.
export const LOCALE_NATIVE_NAMES = {
  en: "English",
  fr: "Français",
  de: "Deutsch",
  it: "Italiano",
  "zh-CN": "简体中文",
  "zh-TW": "繁體中文",
  vi: "Tiếng Việt",
  ko: "한국어",
  ja: "日本語",
  "pt-BR": "Português (Brasil)",
  es: "Español",
  ru: "Русский",
  id: "Indonesia",
  th: "ไทย",
  tr: "Türkçe",
  hi: "हिन्दी",
  "es-419": "Español latinoamericano",
  bn: "বাংলা",
  pl: "Polski",
  nl: "Nederlands",
  fil: "Filipino",
  uk: "Українська",
  ms: "Melayu",
  ro: "Română",
  sv: "Svenska",
  si: "සිංහල",
  cs: "Čeština",
  fi: "Suomi",
  uz: "Oʻzbek",
  kk: "Қазақ тілі",
} as const;

export type SupportedLocale = keyof typeof LOCALE_NATIVE_NAMES;

export const CATALOGS: Record<SupportedLocale, LocaleMessages> = {
  en: EN_MESSAGES,
  ...LOCALES_GROUP_1,
  ...LOCALES_GROUP_2,
  ...LOCALES_GROUP_3,
  ...LOCALES_GROUP_4,
  ...LOCALES_GROUP_5,
  ...LOCALES_GROUP_6,
};

if (process.platform === "darwin") {
  for (const locale of Object.keys(CATALOGS) as SupportedLocale[]) {
    const messages = CATALOGS[locale];
    CATALOGS[locale] = {
      ...messages,
      bridgeIntro: messages.bridgeIntro.replace("Windows", "macOS"),
      bridgeDenied: messages.bridgeDenied.replace("Windows", "macOS"),
      bridgeReverted: messages.bridgeReverted.replace("Windows", "macOS"),
    };
  }
  CATALOGS.en.bridgeIntro = "Bridge compresses model requests locally. A macOS LaunchAgent starts at login and sets the model endpoint for this user session. Turning Bridge off or uninstalling removes these settings.";
  CATALOGS["zh-CN"].bridgeIntro = "Bridge 在本机压缩请求。开启后，macOS 会通过 LaunchAgent 在登录时启动 Bridge，并为当前用户会话设置模型地址。关闭或卸载后自动清理。";
  CATALOGS["zh-TW"].bridgeIntro = "Bridge 在本機壓縮請求。啟用後，macOS 會透過 LaunchAgent 在登入時啟動 Bridge，並為目前的使用者工作階段設定模型位址。關閉或解除安裝後會自動清理。";
} else if (process.platform === "linux") {
  for (const locale of Object.keys(CATALOGS) as SupportedLocale[]) {
    CATALOGS[locale] = linuxMessages(locale, CATALOGS[locale]);
  }
}
