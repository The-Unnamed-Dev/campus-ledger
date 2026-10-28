module.exports = {
  presets: ['module:@react-native/babel-preset'],
  plugins: [
    [
      'babel-plugin-transform-define',
      {
        'process.env.API_BASE_URL': process.env.API_BASE_URL,
      },
    ],
  ],
};
