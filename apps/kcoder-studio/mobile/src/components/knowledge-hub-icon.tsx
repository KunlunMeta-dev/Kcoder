import Svg, { Circle, Ellipse, Path } from "react-native-svg";

export function KnowledgeHubIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg
      accessible={false}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <Ellipse cx={9} cy={5} rx={6.5} ry={2.5} />
      <Path d="M2.5 5v12c0 1.4 2.9 2.5 6.5 2.5h1M2.5 11c0 1.4 2.9 2.5 6.5 2.5h1M15.5 5v5" />
      <Circle cx={16} cy={15.5} r={3.5} />
      <Path d="m18.5 18 3.5 3.5" />
    </Svg>
  );
}
