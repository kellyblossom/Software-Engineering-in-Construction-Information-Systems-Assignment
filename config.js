const env = process.env;

const config = {
    port: env.PORT || 80,
    cookieSecret: env.COOKIE_SECRET || "buildsync_secret",
    uploadDir: env.UPLOAD_DIR || "/app/public/photos",
    db: {
        host: env.DB_HOST || "172.17.0.4",
        user: env.DB_USER || "root",
        password: env.DB_PASSWORD || "123456",
        database: env.DB_NAME || "BuildSync",
        connectTimeout: 60000,
        connectionLimit: 10,
        dateStrings: true
    }
};

module.exports = config;
