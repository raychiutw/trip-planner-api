DELETE FROM oauth_models
WHERE name IN ('AccessToken', 'RefreshToken', 'AuthorizationCode', 'PasswordReset', 'EmailVerification')
  AND substr(id, 1, 3) <> 'h1:';
