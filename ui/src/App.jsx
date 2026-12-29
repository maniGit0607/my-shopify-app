import { AppProvider } from '@shopify/polaris';
import RouteTeller from './routes';
import { BrowserRouter } from 'react-router-dom';
import "@shopify/polaris/build/esm/styles.css"
import en from "@shopify/polaris/locales/en.json";
import ErrorBoundary from './components/ErrorBoundary';

function App() {
  const host = new URLSearchParams(window.location.search).get("host");
  const shop = new URLSearchParams(window.location.search).get("shop");

  // Check if app is running in Shopify Admin (embedded)
  if (!host || !shop) {
    console.warn('App may not be embedded - missing host/shop parameters');
    console.log('Host:', host, 'Shop:', shop);
  } else {
    console.log('App embedded in Shopify Admin for shop:', shop);
  }

  // App Bridge v4 config - works with CDN script
  const appBridgeConfig = {
    apiKey: '84373981d59cc55f6891a0fca310da67',
    host: host || '',
    forceRedirect: true,
  };

  return (
    <BrowserRouter>
      <AppProvider i18n={en}>
        <ErrorBoundary>
          <RouteTeller />
        </ErrorBoundary>
      </AppProvider>
    </BrowserRouter>
  );
}

export default App;
