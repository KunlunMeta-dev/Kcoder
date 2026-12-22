import { loadConversationFonts } from "@/features/conversation/conversation-fonts";
import { ScreenFocusBoundary } from "@/navigation/screen-focus-boundary";
import type { PropsWithChildren } from "react";
import { useEffect, useState } from "react";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { ActivityIndicator, AppState, Platform, Text, View } from "react-native";
import { t } from "@/i18n";
import { en } from "@/i18n/locales/en";
import { AppProvider } from "@/state/AppContext";
import { initTheme, lightColors, refreshSystemTheme, setThemePreference, useTheme } from "@/theme";
import { RootErrorBoundary } from "@/components/root-error-boundary";
import MobileWebDocumentMetadata from "@/navigation/mobile-web-metadata";
import {
  getAppPreferencesSnapshot,
  hydrateAppPreferences,
  subscribeAppPreferences,
} from "@/storage/app-preferences";
import "@/web-styles";
import {
  initLocale,
  refreshSystemLocale,
  setLocalePreference,
  setSystemLocaleReader,
} from "@/i18n";
import { getSystemLocaleTag } from "@/i18n/system-locale";

const screenLayout = ({ children }: PropsWithChildren) => <ScreenFocusBoundary>{children}</ScreenFocusBoundary>;

export default function RootLayout() {
  const [preferencesReady, setPreferencesReady] = useState(false);
  const { colors, mode } = useTheme();

  useEffect(() => {
    void loadConversationFonts();
    let cancelled = false;
    void hydrateAppPreferences()
      .then((loadedPreferences) => {
        if (cancelled) return;
        setSystemLocaleReader(getSystemLocaleTag);
        initLocale(loadedPreferences.language);
        initTheme(loadedPreferences.theme);
        setPreferencesReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        setSystemLocaleReader(getSystemLocaleTag);
        initLocale("system");
        initTheme("system");
        setPreferencesReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!preferencesReady) return;
    const applyPreferences = () => {
      const preferences = getAppPreferencesSnapshot();
      setLocalePreference(preferences.language);
      setThemePreference(preferences.theme);
    };
    applyPreferences();
    return subscribeAppPreferences(applyPreferences);
  }, [preferencesReady]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      refreshSystemLocale();
      refreshSystemTheme();
    });
    return () => subscription.remove();
  }, []);

  if (!preferencesReady) {
    // Static HTML and the first browser render must agree before preferences load.
    const initialColors = Platform.OS === "web" ? lightColors : colors;
    const loadingLabel = Platform.OS === "web"
      ? en["welcome.loading_local_connection_config"]
      : t("welcome.loading_local_connection_config");
    return (
      <View testID="mobile-startup-loading" style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, backgroundColor: initialColors.background }}>
        <ActivityIndicator color={initialColors.text} />
        <Text role="status" accessibilityLiveRegion="polite" style={{ color: initialColors.textMuted }}>{loadingLabel}</Text>
      </View>
    );
  }
  return (
    <RootErrorBoundary>
      <AppProvider>
        <MobileWebDocumentMetadata />
        <StatusBar style={mode === "dark" ? "light" : "dark"} />
        <Stack
          screenLayout={screenLayout}
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: colors.background },
            animation: "fade",
          }}
        >
          <Stack.Screen name="index" />
          <Stack.Screen name="welcome" />
          <Stack.Screen name="connect" />
          <Stack.Screen name="h/[profileId]" />
          <Stack.Screen name="new" />
          <Stack.Screen name="settings" />
          <Stack.Screen name="settings-section" options={{ animation: "slide_from_right" }} />
          <Stack.Screen name="settings-connections" options={{ animation: "slide_from_right" }} />
          <Stack.Screen name="settings-appearance" options={{ animation: "slide_from_right" }} />
          <Stack.Screen name="settings-terminal" options={{ animation: "slide_from_right" }} />
          <Stack.Screen name="settings-diagnostics" options={{ animation: "slide_from_right" }} />
          <Stack.Screen name="settings-about" options={{ animation: "slide_from_right" }} />
          <Stack.Screen name="knowledge-hub" options={{ animation: "slide_from_right" }} />
          <Stack.Screen name="sessions" />
          <Stack.Screen name="open-project" />
          <Stack.Screen name="pair-scan" />
          <Stack.Screen name="server-editor" />
        </Stack>
      </AppProvider>
    </RootErrorBoundary>
  );
}
