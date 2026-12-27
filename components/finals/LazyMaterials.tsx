"use client";

import { lazy, Suspense, type ComponentProps } from "react";
import type { Materials as MaterialsComponent } from "./Materials";
import { CourseViewFallback } from "./CourseViewFallback";

const MaterialsLazy = lazy(() =>
  import("./Materials").then((mod) => ({ default: mod.Materials })),
);

export type LazyMaterialsProps = ComponentProps<typeof MaterialsComponent>;

export function LazyMaterials(props: LazyMaterialsProps) {
  return (
    <Suspense fallback={<CourseViewFallback label="Loading materials…" />}>
      <MaterialsLazy {...props} />
    </Suspense>
  );
}
