-- 팀 역할: 작업실이 만드는 꾸밈용 역할과 그 역할을 받은 팀원 (domains/workspaces/team-role.service.ts)
-- 팀원이 나가면(workspace_members 행 삭제) 받은 역할 행도 함께 지워지고, 역할을 지우면 받은 팀원 행도 지워진다 (ON DELETE CASCADE)
-- CreateTable
CREATE TABLE `team_roles` (
    `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    `public_id` CHAR(26) NOT NULL,
    `workspace_id` BIGINT UNSIGNED NOT NULL,
    `name` VARCHAR(20) NOT NULL,
    `color` CHAR(7) NOT NULL,
    `position` INTEGER NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `team_roles_public_id_key`(`public_id`),
    UNIQUE INDEX `team_roles_workspace_id_name_key`(`workspace_id`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `team_role_members` (
    `team_role_id` BIGINT UNSIGNED NOT NULL,
    `workspace_member_id` BIGINT UNSIGNED NOT NULL,

    INDEX `team_role_members_workspace_member_id_idx`(`workspace_member_id`),
    PRIMARY KEY (`team_role_id`, `workspace_member_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `team_roles` ADD CONSTRAINT `team_roles_workspace_id_fkey` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `team_role_members` ADD CONSTRAINT `team_role_members_team_role_id_fkey` FOREIGN KEY (`team_role_id`) REFERENCES `team_roles`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `team_role_members` ADD CONSTRAINT `team_role_members_workspace_member_id_fkey` FOREIGN KEY (`workspace_member_id`) REFERENCES `workspace_members`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

