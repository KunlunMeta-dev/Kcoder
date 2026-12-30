import { Image } from 'react-native';

/** Web keeps the original SVG artwork without loading a native SVG module. */
export function ChannelPlatformIcon({ xml }: { xml: string }) {
  return <Image source={{ uri: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}` }}
    accessible={false} style={{ width: 16, height: 16 }} />;
}
