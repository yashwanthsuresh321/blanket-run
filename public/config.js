// Where the API lives and how people sign in. Empty: the same server that serves this page (npm start), where
// there is no sign-in and the name typed in the page is the volunteer.
// infra/deploy-frontend.mjs replaces this file with the API Gateway URL and the Cognito user pool on Amplify.
window.BLANKET_API = '';
window.BLANKET_AUTH = null;
