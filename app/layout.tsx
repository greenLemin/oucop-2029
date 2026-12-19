import type { Metadata } from "next";
import { Inter, JetBrains_Mono, Lora } from "next/font/google";
import { AppearanceSync } from "@/components/finals/Appearance";
import { CitationDrawerProvider } from "@/components/finals/CitationDrawer";
import { themeBootstrap } from "@/components/finals/theme-preference";
import "./globals.css";

const lora = Lora({
  subsets: ["latin"],
  weight: ["500"],
  variable: "--font-title",
  display: "swap",
});

const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-sans",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["500", "600"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: { default: "P2 Finals Launcher", template: "%s · P2 Finals Launcher" },
  description:
    "Practice for P2 finals with premade and AI-generated exams, saved review, and course materials.",
  openGraph: {
    type: "website",
    siteName: "P2 Finals Launcher",
    title: "P2 Finals Launcher",
    description:
      "Study for P2 finals with premade practice, AI-generated exams, quick drills, and course PDFs.",
  },
  robots: { index: false, follow: false },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      className={`${lora.variable} ${inter.variable} ${jetbrainsMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <meta
          name="color-scheme"
          content="light dark"
          suppressHydrationWarning
        />
        <script dangerouslySetInnerHTML={{ __html: themeBootstrap }} />
      </head>
      <body>
        <AppearanceSync />
        <a className="skip-link" href="#main-content">
          Skip to content
        </a>
        <CitationDrawerProvider>{children}</CitationDrawerProvider>
      </body>
    </html>
  );
}
