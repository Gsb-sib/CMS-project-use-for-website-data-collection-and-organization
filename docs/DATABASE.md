# 数据库说明

公开仓库不包含任何开发者本机、客户环境或演示环境中的真实数据库内容。

## 为什么不提交数据库

数据库可能包含：

- 已采集网站的标题、正文、商品信息和链接。
- 媒体文件索引、来源 URL 和镜像资源记录。
- 用户账号、密码哈希和权限关系。
- 客户或第三方网站内容。

这些内容不适合进入公开仓库。仓库只提供源码、初始化逻辑、配置模板和使用说明。

## 运行时数据库

默认运行时使用 MySQL：

```dotenv
DB_CLIENT=mysql
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_DATABASE=cms_project
MYSQL_USER=cms_user
MYSQL_PASSWORD=your-password
```

首次启动会自动创建表结构。主要数据表包括：

- `sites`
- `users`
- `categories`
- `contents`
- `content_categories`
- `media`
- `templates`
- `mirror_resources`
- `link_label_rules`
- `schema_migrations`

SQLite 仅用于旧版本迁移和部分测试场景。

## 推荐初始化方式

创建专用数据库和专用用户：

```sql
CREATE DATABASE cms_project CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'cms_user'@'localhost' IDENTIFIED BY 'replace-with-a-strong-password';
GRANT ALL PRIVILEGES ON cms_project.* TO 'cms_user'@'localhost';
FLUSH PRIVILEGES;
```

然后配置 `.env` 并启动项目：

```powershell
Copy-Item .env.example .env
npm install
npm start
```

程序会在空库中自动创建所需表结构和初始管理员账号。

## SQLite 迁移

如需从旧 SQLite 数据迁移到 MySQL：

```powershell
npm run migrate:mysql
```

迁移前请确认目标 MySQL 数据库为空，并先备份旧数据。

## 备份建议

生产或正式演示前，建议导出 MySQL：

```powershell
mysqldump -h 127.0.0.1 -u cms_user -p cms_project > cms_project.sql
```

同时备份：

```text
uploads/
```

`generated-sites/` 可以重新生成，不建议作为唯一备份来源。
