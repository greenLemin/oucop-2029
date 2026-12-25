import { Inter, JetBrains_Mono, Lora } from "next/font/google";

export const lora = Lora({
  subsets: ["latin"],
  weight: ["500"],
  variable: "--font-title",
  display: "swap",
});

export const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-sans",
  display: "swap",
});

export const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["500", "600"],
  variable: "--font-mono",
  display: "swap",
});

export const rootFontVariables = `${lora.variable} ${inter.variable} ${jetbrainsMono.variable}`;
