import { redirect } from "next/navigation";

const ShopRootPage = async (props: { params: Promise<{ shopId: string }> }) => {
  const params = await props.params;
  redirect(`/admin/${params.shopId}/dashboard`);
};

export default ShopRootPage;
