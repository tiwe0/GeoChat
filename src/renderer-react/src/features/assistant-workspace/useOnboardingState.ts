import { useCallback, useEffect, useState } from "react";
import { createStructuredLogger } from "@geochat-ai/app/structured-logger";
import { nativePreferences } from "../../lib/nativePreferences";

const logger = createStructuredLogger("assistant.onboarding-state");

export const ONBOARDING_TOUR_STORAGE_KEY = "geogebraCopilotOnboardingTourCompleted";
export const FIRST_RUN_SETUP_DISMISSED_KEY = "geogebraCopilotFirstRunSetupDismissed";
export const ONBOARDING_TOUR_VERSION = 3;

export function shouldAutoLaunchOnboardingTour(input: {
  onboardingReady: boolean;
  hasConfiguredProvider: boolean;
  setupDismissed: boolean;
  explicitlyRequested: boolean;
}): boolean {
  if (!input.onboardingReady) return false;
  if (input.explicitlyRequested) return true;
  // Never auto-launch the 12-step Joyride wall when the user has zero configured
  // provider API keys or has already dismissed the first-run setup card.
  if (!input.hasConfiguredProvider || input.setupDismissed) return false;
  return true;
}

export function shouldShowFirstRunSetup(input: {
  onboardingReady: boolean | null;
  hasConfiguredProvider: boolean;
  setupDismissed: boolean;
}): boolean {
  return input.onboardingReady !== null && !input.hasConfiguredProvider && !input.setupDismissed;
}

function readInitialSetupDismissed(): boolean {
  try {
    return nativePreferences().get(FIRST_RUN_SETUP_DISMISSED_KEY) === true;
  } catch {
    return false;
  }
}

export function useOnboardingState() {
  const [ready, setReady] = useState<boolean | null>(null);
  const [setupDismissed, setSetupDismissed] = useState<boolean>(readInitialSetupDismissed);
  const [explicitlyRequested, setExplicitlyRequested] = useState<boolean>(false);

  useEffect(() => {
    try {
      setReady(nativePreferences().get(ONBOARDING_TOUR_STORAGE_KEY) !== ONBOARDING_TOUR_VERSION);
      setSetupDismissed(nativePreferences().get(FIRST_RUN_SETUP_DISMISSED_KEY) === true);
    } catch (error) {
      logger.debug("state_read_failed", "ONBOARDING_STATE_READ_FAILED", { error });
      setReady(true);
      setSetupDismissed(false);
    }
  }, []);

  const complete = useCallback(() => {
    setReady(false);
    setExplicitlyRequested(false);
    void nativePreferences()
      .set(ONBOARDING_TOUR_STORAGE_KEY, ONBOARDING_TOUR_VERSION)
      .catch((error) => {
        logger.warn("state_write_failed", "ONBOARDING_STATE_WRITE_FAILED", { error });
        setReady(true);
      });
  }, []);

  const restart = useCallback(() => {
    setReady(false);
    setExplicitlyRequested(true);
    void nativePreferences()
      .remove(ONBOARDING_TOUR_STORAGE_KEY)
      .then(
        () => setReady(true),
        () => setReady(true),
      );
  }, []);

  const dismissSetup = useCallback(() => {
    setSetupDismissed(true);
    void nativePreferences()
      .set(FIRST_RUN_SETUP_DISMISSED_KEY, true)
      .catch((error) => {
        logger.warn("setup_dismiss_write_failed", "ONBOARDING_SETUP_DISMISS_FAILED", { error });
      });
  }, []);

  return { ready, setupDismissed, explicitlyRequested, complete, restart, dismissSetup };
}
