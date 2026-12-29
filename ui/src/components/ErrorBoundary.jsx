import React from 'react';
import { Page, Box, Banner, Button } from '@shopify/polaris';

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, info) {
    console.error('[UI ErrorBoundary]', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <Page>
          <Box padding="400">
            <Banner
              tone="critical"
              title="Something went wrong while rendering this view"
            >
              <p>{this.state.error?.message || 'An unexpected error occurred.'}</p>
              <Box paddingBlockStart="200">
                <Button onClick={() => this.setState({ hasError: false, error: null })}>
                  Try Again
                </Button>
              </Box>
            </Banner>
          </Box>
        </Page>
      );
    }

    return this.props.children;
  }
}
