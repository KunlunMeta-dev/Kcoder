import { useEffect, useRef } from "react";
import { Animated, Easing, Platform } from "react-native";
import { LoaderCircle } from "lucide-react-native";
import { useTextAnimationAllowed } from "./useTextAnimationAllowed";

/** Uses the desktop glyph while respecting native motion and application visibility. */
export function ProcessingSpinner({ color }: { color: string }) {
  const allowed = useTextAnimationAllowed();
  const rotation = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!allowed) return;
    const animation = Animated.loop(Animated.timing(rotation, {
      toValue: 1, duration: 1000, easing: Easing.linear, useNativeDriver: Platform.OS !== "web",
    }));
    animation.start();
    return () => { animation.stop(); rotation.setValue(0); };
  }, [allowed, rotation]);
  return <Animated.View testID="processing-live-glyph" accessible={false}
    style={{ width: 20, height: 20, transform: [{ rotate: rotation.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }] }}>
    <LoaderCircle size={20} color={color} />
  </Animated.View>;
}
