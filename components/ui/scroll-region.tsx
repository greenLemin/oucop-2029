import type { ComponentPropsWithoutRef, Ref } from "react";

type AccessibleNameProps =
  | { "aria-label": string; "aria-labelledby"?: string }
  | { "aria-labelledby": string; "aria-label"?: string };

type ScrollRegionBaseProps = AccessibleNameProps & {
  role?: "region" | "group";
};

type DivScrollRegionProps = ScrollRegionBaseProps & {
  as?: "div";
  ref?: Ref<HTMLDivElement>;
} & Omit<
    ComponentPropsWithoutRef<"div">,
    "tabIndex" | "role" | "aria-label" | "aria-labelledby"
  >;

type PreScrollRegionProps = ScrollRegionBaseProps & {
  as: "pre";
  ref?: Ref<HTMLPreElement>;
} & Omit<
    ComponentPropsWithoutRef<"pre">,
    "tabIndex" | "role" | "aria-label" | "aria-labelledby"
  >;

export type ScrollRegionProps = DivScrollRegionProps | PreScrollRegionProps;

export function ScrollRegion(props: ScrollRegionProps) {
  if (props.as === "pre") {
    const { as: _as, ref, role, ...rest } = props;
    void _as;
    return (
      <pre
        {...rest}
        ref={ref}
        tabIndex={0}
        role={role}
        data-scroll-region=""
      />
    );
  }

  const { as: _as, ref, role, ...rest } = props;
  void _as;
  return (
    <div
      {...rest}
      ref={ref}
      tabIndex={0}
      role={role}
      data-scroll-region=""
    />
  );
}
