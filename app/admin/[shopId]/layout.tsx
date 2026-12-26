import { ReactNode } from "react";
import { requireShopAccess } from "../_utils/requireOwner";
import AdminHeader from "./_components/AdminHeader";
import AdminBottomNav from "./_components/AdminBottomNav";

interface IProps {
  children: ReactNode;
  params: Promise<{ shopId: string }>;
}

const ShopAdminLayout = async ({ children, params }: IProps) => {
  const { shop } = await requireShopAccess((await params).shopId);

  return (
    <>
      <AdminHeader shopName={shop.name} shopId={shop.id} shopImageUrl={shop.imageUrl} />
      <div className="pb-24 lg:pb-12">{children}</div>
      <AdminBottomNav shopId={shop.id} />
    </>
  );
};

export default ShopAdminLayout;
