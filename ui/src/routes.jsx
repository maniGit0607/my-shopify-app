import { useRoutes } from 'react-router-dom';
// layouts
import Home from './components/Home';
import SubscriptionGate from './components/SubscriptionGate';
import PrivacyPolicy from './components/PrivacyPolicy';

// ----------------------------------------------------------------------

export default function RouteTeller() {
  return useRoutes([
    {
      path: 'privacy',
      element: <PrivacyPolicy />,
    },
    {
      path: '',
      children: [
        { 
          path: '', 
          element: (
            <SubscriptionGate>
              <Home />
            </SubscriptionGate>
          ) 
        },
      ]
    }
  ]);
}
