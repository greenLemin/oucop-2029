"use client";

import { Component, type ErrorInfo, type ReactNode } from "react";

export type CitationDrawerErrorBoundaryProps = {
  resetKey: string | number;
  fallback: ReactNode;
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
  children: ReactNode;
};

export type CitationDrawerErrorBoundaryState = {
  error: Error | null;
  resetKey: string | number;
};

export function deriveCitationDrawerErrorBoundaryState(
  props: Pick<CitationDrawerErrorBoundaryProps, "resetKey">,
  state: CitationDrawerErrorBoundaryState,
): CitationDrawerErrorBoundaryState | null {
  if (props.resetKey !== state.resetKey) {
    return {
      error: null,
      resetKey: props.resetKey,
    };
  }
  return null;
}

export class CitationDrawerErrorBoundary extends Component<
  CitationDrawerErrorBoundaryProps,
  CitationDrawerErrorBoundaryState
> {
  constructor(props: CitationDrawerErrorBoundaryProps) {
    super(props);
    this.state = {
      error: null,
      resetKey: props.resetKey,
    };
  }

  static getDerivedStateFromProps(
    props: CitationDrawerErrorBoundaryProps,
    state: CitationDrawerErrorBoundaryState,
  ): CitationDrawerErrorBoundaryState | null {
    return deriveCitationDrawerErrorBoundaryState(props, state);
  }

  static getDerivedStateFromError(error: unknown): Partial<CitationDrawerErrorBoundaryState> {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    this.props.onError?.(error, errorInfo);
  }

  render() {
    if (this.state.error) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}
