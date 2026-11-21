module.exports = function (api) {
  api.cache.using(() =>
    JSON.stringify([
      process.env.API_BASE_URL,
      process.env.AUTH_RESET_LINK_URL,
      process.env.AUTH_DIRECT_REGISTRATION,
      process.env.AUTH_PHONE_SMS,
    ]),
  );
  return {
    presets: ['module:@react-native/babel-preset'],
    plugins: [
      [
        'babel-plugin-transform-define',
        {
          'process.env.API_BASE_URL': process.env.API_BASE_URL,
          'process.env.AUTH_RESET_LINK_URL': process.env.AUTH_RESET_LINK_URL,
          'process.env.AUTH_DIRECT_REGISTRATION':
            process.env.AUTH_DIRECT_REGISTRATION,
          'process.env.AUTH_PHONE_SMS': process.env.AUTH_PHONE_SMS,
        },
      ],
    ],
  };
};
