import { useState } from "react";
import { Box, Button, Link, Stack, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import { APP_VERSION } from "../../../../../shared/desktop/platform";
import aboutBannerUrl from "../../../assets/settings/geochat-about-banner.png";
import authorImageUrl from "../../../assets/settings/thanks/author.jpg";
import sponsorImageUrl from "../../../assets/settings/thanks/wechat.png";

const logger = createStructuredLogger("desktop.about-settings");

/**
 * Who made this, under what licence, and standing on whose shoulders.
 *
 * Carried over from the SolidJS renderer rather than reinvented: these are
 * real people and real projects, and the acknowledgement list is the one part
 * of a settings screen that must not be approximated.
 */
const OPEN_SOURCE_CREDITS = [
  { name: "GeoGebra", href: "https://github.com/geogebra/geogebra", key: "geogebra" },
  { name: "OpenLMLab/GAOKAO-Bench", href: "https://github.com/OpenLMLab/GAOKAO-Bench", key: "gaokao" },
  { name: "whyNLP/Conic10K", href: "https://github.com/whyNLP/Conic10K", key: "conic10k" },
] as const;

type PersonCredit = {
  name?: string;
  nameKey?: string;
  noteKey?: string;
};

const PEOPLE_CREDITS: readonly PersonCredit[] = [
  { name: "Neal", noteKey: "about.people.nealNote" },
  { nameKey: "about.people.zhangYuhaoName", noteKey: "about.people.zhangYuhaoNote" },
  { nameKey: "about.people.zhangZhiyongName" },
  { nameKey: "about.people.zhenzhenName" },
  { nameKey: "about.people.zgyName" },
  { nameKey: "about.people.miaomiaoName", noteKey: "about.people.miaomiaoNote" },
  { nameKey: "about.people.fzmName" },
  { name: "cortexsat" },
];

const WECHAT_ID = "I0v0ry";

export function AboutSettings() {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const copyWechat = async () => {
    try {
      await navigator.clipboard.writeText(WECHAT_ID);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch (caughtError) {
      logger.warn("wechat_id_copy_failed", "ABOUT_CLIPBOARD_COPY_FAILED", { error: caughtError });
      // Clipboard access can be refused; the id is on screen either way.
    }
  };

  return (
    <Stack className="settings-page" spacing={2.5}>
      <Box
        component="img"
        src={aboutBannerUrl}
        alt={t("about.bannerAlt")}
        sx={{
          display: "block",
          width: "100%",
          maxHeight: 150,
          aspectRatio: "1400 / 560",
          objectFit: "cover",
          borderRadius: 3,
          border: "1px solid",
          borderColor: "divider",
        }}
      />
      <Box className="settings-about-grid">
        <Stack className="settings-about-section settings-about-wide" spacing={0.75}>
          <Typography variant="subtitle1" sx={{ fontWeight: 750 }}>
            {t("common.appName")}{" "}
            <Typography component="span" variant="caption" color="text.secondary">
              v{APP_VERSION}
            </Typography>
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.6 }}>
            {t("about.projectBody")}
          </Typography>
        </Stack>

        <Stack className="settings-about-section" spacing={1}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            {t("about.author")}
          </Typography>
          <Stack className="settings-about-author" direction="row" spacing={1.5}>
            <Box
              component="img"
              src={authorImageUrl}
              alt={t("about.authorImageAlt")}
              sx={{
                width: 64,
                height: 64,
                borderRadius: 2,
                objectFit: "cover",
                flexShrink: 0,
                border: "1px solid",
                borderColor: "divider",
              }}
            />
            <Stack spacing={1} sx={{ minWidth: 0, flex: 1 }}>
              <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.55 }}>
                {t("about.authorBody")}
              </Typography>
              <Stack direction="row" spacing={1.5} sx={{ alignItems: "center", flexWrap: "wrap", rowGap: 0.5 }}>
                <Link href="https://space.bilibili.com/266909334" target="_blank" rel="noreferrer" variant="body2">
                  {t("about.bilibili")}
                </Link>
                <Link href="https://github.com/tiwe0" target="_blank" rel="noreferrer" variant="body2">
                  GitHub
                </Link>
                <Button
                  size="small"
                  variant="text"
                  sx={{ p: 0, minWidth: 0, minHeight: 0, lineHeight: 1.5 }}
                  onClick={() => void copyWechat()}
                >
                  {copied ? t("about.copied") : `${t("about.wechat")} · ${WECHAT_ID}`}
                </Button>
              </Stack>
            </Stack>
          </Stack>
        </Stack>

        <Stack className="settings-about-section" spacing={1}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            {t("about.credits")}
          </Typography>
          {OPEN_SOURCE_CREDITS.map((credit) => (
            <Box key={credit.name}>
              <Link href={credit.href} target="_blank" rel="noreferrer" variant="body2" sx={{ fontWeight: 600 }}>
                {credit.name}
              </Link>
              <Typography variant="caption" color="text.secondary" sx={{ display: "block", lineHeight: 1.5 }}>
                {t(`about.${credit.key}Credit`)}
              </Typography>
            </Box>
          ))}
        </Stack>

        <Stack className="settings-about-section settings-about-wide" spacing={1}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            {t("about.peopleCredits")}
          </Typography>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75 }}>
            {PEOPLE_CREDITS.map((person) => {
              const displayName = person.nameKey ? t(person.nameKey) : (person.name ?? "");
              const note = person.noteKey ? t(person.noteKey) : null;
              return (
                <Box
                  key={person.name ?? person.nameKey}
                  sx={{ px: 1.25, py: 0.75, borderRadius: 1.5, backgroundColor: "primary.light" }}
                >
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {displayName}
                    {note ? ` · ${note}` : ""}
                  </Typography>
                </Box>
              );
            })}
          </Box>
        </Stack>

        <Stack className="settings-about-section" spacing={1}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            {t("about.sponsorTitle")}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ lineHeight: 1.5 }}>
            {t("about.sponsorBody")}
          </Typography>
          <Box
            component="img"
            src={sponsorImageUrl}
            alt={t("about.sponsorImageAlt")}
            sx={{
              display: "block",
              width: "min(100%, 200px)",
              height: "auto",
              borderRadius: 2,
              border: "1px solid",
              borderColor: "divider",
            }}
          />
        </Stack>

        <Stack className="settings-about-section settings-about-wide" spacing={0.5}>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            {t("about.licence")}
          </Typography>
          {/* Verbatim from NOTICE. The vendored GeoGebra runtime is not ours and carries its own terms. */}
          <Typography variant="caption" color="text.secondary">
            {t("about.copyright")}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {t("about.licenceBody")}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {t("about.thirdParty")}
          </Typography>
        </Stack>
      </Box>
    </Stack>
  );
}
