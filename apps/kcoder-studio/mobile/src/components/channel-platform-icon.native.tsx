import { SvgXml } from 'react-native-svg';

export function ChannelPlatformIcon({ xml }: { xml: string }) {
  return <SvgXml xml={xml} width={16} height={16} accessible={false} />;
}
