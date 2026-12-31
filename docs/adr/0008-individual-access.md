# Separate personal sessions from merchant credentials

A person can belong to several organizations. A merchant remains the payment isolation boundary. The browser names one merchant for each operation and the API checks current membership there. Selecting another merchant never changes the scope of a pending command. Legacy demo tenants cannot be claimed, and a personal session cannot open the isolated real-money trial. This preserves old integrations at the cost of two explicit local sign-in paths.
