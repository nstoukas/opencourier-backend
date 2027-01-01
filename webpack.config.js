const path = require('path')
const ForkTsCheckerWebpackPlugin = require('fork-ts-checker-webpack-plugin')

const developmentLoaders = [
  {
    loader: 'thread-loader',
    options: process.env.WEBPACK_WATCH_MODE === 'true' ? { poolTimeout: Infinity } : {},
  },
  'cache-loader',
]
const isDevelopment = process.env.NODE_ENV !== 'production'

module.exports = {
  resolve: {
    extensions: ['.ts', '.tsx', '.js', '.jsx'],
    alias: {
      '@prisma/types': path.resolve(__dirname, 'prisma/client'),
    },
    modules: [path.resolve(__dirname), 'node_modules'],
  },
  plugins: isDevelopment ? [new ForkTsCheckerWebpackPlugin()] : [],
  module: {
    rules: [
      {
        test: /\.ts$/,
        exclude: /node_modules/,
        use: [
          ...(isDevelopment ? developmentLoaders : []),
          {
            loader: 'ts-loader',
            options: {
              happyPackMode: true,
            },
          },
        ],
      },
    ],
  },
}
