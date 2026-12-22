import { Text, View } from "react-native";
import type { GatewayHttpErrorPresentation } from "@/gateway/http-errors";
import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";
import { useTheme } from "@/theme";

/** Render only request facts captured by the failed operation, without its credentials. */
export function GatewayHttpErrorDetails({ error }: { error: GatewayHttpErrorPresentation }) {
  const locale = useLocale();
  const { colors } = useTheme();
  const style = { color: colors.textDim, fontSize: 12, lineHeight: 18 };
  return <View>
    <Text selectable style={style}>{t("connect.http_status_detail", { status: error.status })}</Text>
    {error.endpoint ? <Text selectable style={style}>{t("connect.request_endpoint", { value: error.endpoint })}</Text> : null}
    <Text selectable style={style}>{t("connect.request_time", { value: new Date(error.occurredAt).toLocaleString(locale) })}</Text>
    {error.requestId ? <Text selectable style={style}>{t("connect.request_id", { value: error.requestId })}</Text> : null}
  </View>;
}
