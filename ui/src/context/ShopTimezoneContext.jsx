import { createContext, useContext } from 'react';

const ShopTimezoneContext = createContext('UTC');

export function ShopTimezoneProvider({ timezone, children }) {
  const resolved = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return (
    <ShopTimezoneContext.Provider value={resolved}>
      {children}
    </ShopTimezoneContext.Provider>
  );
}

export function useShopTimezone() {
  return useContext(ShopTimezoneContext);
}
